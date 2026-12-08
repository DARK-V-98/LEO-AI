import { NextRequest, NextResponse } from "next/server";
import chromium from "@sparticuz/chromium";
import { chromium as playwrightChromium } from "playwright-core";
import { generateApeuniReview, scoreSpeaking } from "@/lib/llmRouter";

// This launches a real headless Chromium subprocess, which needs the
// Node runtime (the project's Next.js version makes that the only option
// under cacheComponents, so there's no separate "runtime" export here).
// maxDuration is a request, not a guarantee: the plan's own
// function-timeout limit still applies.
export const maxDuration = 60;

// APEUni's answer pages are a client-side-rendered app: the HTML itself
// carries no data, and even its own API returns an obfuscated blob that
// only the page's own JS can decrypt — confirmed by fetching the raw page
// (empty) and the raw API response (an opaque encoded string) directly,
// before trying this. The only way to get the real audio/image URLs is to
// actually run the page's JS in a real browser and watch what it loads,
// which is what this does.
const ALLOWED_HOSTS = new Set(["apeuni.com", "www.apeuni.com", "ptexj.com", "www.ptexj.com"]);

// Matches the direct media URLs the page ends up loading once its own JS
// decrypts the answer data — confirmed by watching real network traffic
// for a real describe_images answer link (S3 for audio, CloudFront/OSS
// for the image). Kept broad on extension/host rather than hardcoding the
// exact buckets seen, since those are implementation details that could
// change without notice.
const AUDIO_URL_PATTERN = /\.(wav|mp3|m4a|aac|ogg)(\?|$)/i;
const IMAGE_URL_PATTERN = /\.(jpg|jpeg|png|webp)(\?|$)/i;
const MEDIA_HOST_PATTERN = /(amazonaws\.com|cloudfront\.net|aliyuncs\.com)$/i;

function isValidApeuniAnswerUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) return null;
  if (!url.pathname.includes("/practice/answer_item")) return null;
  if (url.searchParams.get("model") !== "describe_images") return null;
  if (!url.searchParams.get("answer_id") || !url.searchParams.get("signature")) return null;
  return url;
}

async function fetchAsBase64(url: string): Promise<{ base64: string; mimeType: string } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const mimeType = res.headers.get("content-type")?.split(";")[0] || guessMimeFromUrl(url);
    return { base64: buf.toString("base64"), mimeType };
  } catch {
    return null;
  }
}

function guessMimeFromUrl(url: string): string {
  if (/\.wav(\?|$)/i.test(url)) return "audio/wav";
  if (/\.mp3(\?|$)/i.test(url)) return "audio/mpeg";
  if (/\.m4a(\?|$)/i.test(url)) return "audio/mp4";
  if (/\.(jpg|jpeg)(\?|$)/i.test(url)) return "image/jpeg";
  if (/\.png(\?|$)/i.test(url)) return "image/png";
  if (/\.webp(\?|$)/i.test(url)) return "image/webp";
  return "application/octet-stream";
}

export type ApeuniScore = {
  contentScore: number;
  contentMax: number;
  pronunciationScore: number;
  fluencyScore: number;
  overallScore: number;
  transcript: string;
};

/** Splits an "X/Y" string (e.g. "6/6", "83/90") into its two numbers. */
function parseFraction(text: string | null): { value: number; max: number } | null {
  const match = text?.match(/(\d+)\s*\/\s*(\d+)/);
  if (!match) return null;
  return { value: Number(match[1]), max: Number(match[2]) };
}

/** Reads the score breakdown and transcript APEUni's OWN AI scoring
 * engine computed and displays on the page. NOT used as the score LEO
 * reports anymore (an earlier version of this trusted it as
 * authoritative; the call now is to always use our own engine's score
 * instead, by explicit decision, even where it disagrees with APEUni's
 * own number) — kept around only because the transcript text is a handy
 * sanity check, and failing to read it should never block the real
 * scoring path below. data-row-key is Ant Design's own stable row
 * identifier (content/pronunciation/fluency) — independent of display
 * language, unlike the visible English labels. span[type] selects
 * exactly the per-word transcript spans, independent of the
 * styled-components class hashes (which can change on APEUni's own next
 * deploy). */
async function extractAnswerData(
  page: import("playwright-core").Page
): Promise<ApeuniScore | null> {
  const raw = await page.evaluate(() => {
    function scoreFor(key: string): string | null {
      const row = document.querySelector(`tr[data-row-key="${key}"]`);
      const span = row?.querySelector("td.ant-table-row-cell-break-word span");
      return span ? span.textContent?.trim() ?? null : null;
    }
    const overallEl = document.querySelector("#tips b");
    const words = Array.from(document.querySelectorAll("span[type]"))
      .map((s) => s.textContent ?? "")
      .join(" ");
    return {
      content: scoreFor("content"),
      pronunciation: scoreFor("pronunciation"),
      fluency: scoreFor("fluency"),
      overall: overallEl?.textContent?.trim() ?? null,
      transcript: words.trim(),
    };
  });

  const content = parseFraction(raw.content);
  const pronunciation = parseFraction(raw.pronunciation);
  const fluency = parseFraction(raw.fluency);
  const overall = raw.overall ? Number(raw.overall) : NaN;
  if (!content || !pronunciation || !fluency || !Number.isFinite(overall) || !raw.transcript) {
    return null;
  }

  return {
    contentScore: content.value,
    contentMax: content.max,
    pronunciationScore: pronunciation.value,
    fluencyScore: fluency.value,
    overallScore: overall,
    transcript: raw.transcript,
  };
}

/** Loads the APEUni answer page in a real headless browser, watches
 * network traffic for the first audio and image URL it loads from a
 * known media host (that's the page's own JS handing us the decrypted
 * data, same as a human watching it in a real browser would see), then
 * reads the already-computed score breakdown straight off the rendered
 * page. */
async function extractAnswerPage(
  pageUrl: string
): Promise<{ audioUrl?: string; imageUrl?: string; score: ApeuniScore | null }> {
  const browser = await playwrightChromium.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  try {
    const page = await browser.newPage();
    const found: { audioUrl?: string; imageUrl?: string } = {};

    page.on("request", (req) => {
      const url = req.url();
      if (!MEDIA_HOST_PATTERN.test(new URL(url).hostname)) return;
      if (!found.audioUrl && AUDIO_URL_PATTERN.test(url)) found.audioUrl = url;
      if (!found.imageUrl && IMAGE_URL_PATTERN.test(url)) found.imageUrl = url;
    });

    await page.goto(pageUrl, { waitUntil: "networkidle", timeout: 25_000 }).catch(() => {});
    // Give a little extra time in case the audio/image request fires just
    // after networkidle (e.g. lazy-loaded just below the fold).
    for (let i = 0; i < 10 && (!found.audioUrl || !found.imageUrl); i++) {
      await page.waitForTimeout(500);
    }
    const score = await extractAnswerData(page).catch(() => null);
    return { ...found, score };
  } finally {
    await browser.close();
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const rawUrl = typeof body?.url === "string" ? body.url.trim() : "";
  if (!rawUrl) return NextResponse.json({ error: "url is required" }, { status: 400 });

  const parsed = isValidApeuniAnswerUrl(rawUrl);
  if (!parsed) {
    return NextResponse.json(
      { error: "Not a recognized APEUni describe_images answer link" },
      { status: 400 }
    );
  }

  // Not awaited for its result below — see the comment on
  // extractAnswerData: this is debug-only now, never blocks scoring.
  const { audioUrl, imageUrl } = await extractAnswerPage(parsed.toString());
  if (!audioUrl || !imageUrl) {
    return NextResponse.json(
      { error: "Couldn't find the audio/image for that answer — the link may have expired" },
      { status: 502 }
    );
  }

  const [audio, image] = await Promise.all([fetchAsBase64(audioUrl), fetchAsBase64(imageUrl)]);
  if (!audio || !image) {
    return NextResponse.json({ error: "Found the media URLs but couldn't download them" }, { status: 502 });
  }

  // Our own engine scores it — by explicit decision, this is what LEO
  // reports, not whatever APEUni's own page showed, even where the two
  // disagree.
  const result = await scoreSpeaking({
    taskType: "describe_image",
    audioBase64: audio.base64,
    audioMimeType: audio.mimeType,
    imageBase64: image.base64,
    imageMimeType: image.mimeType,
  });
  if (!result) {
    return NextResponse.json({ error: "Speaking scoring failed or is unavailable" }, { status: 502 });
  }
  const score = {
    contentScore: result.contentScore ?? 0,
    contentMax: 90,
    pronunciationScore: result.pronunciationScore,
    fluencyScore: result.fluencyScore,
    overallScore: result.overallScore,
    transcript: result.transcript,
  };

  // A real, specific critique (not just the score) — what the response
  // covered or missed from the image, audible pronunciation/fluency
  // issues (pauses/hesitations, mispronounced sounds, flat "robotic"
  // delivery), concrete fixes — generated from the actual audio+image
  // with our own score given as fixed context so it only explains that
  // score rather than inventing its own. Best-effort: a null review
  // still ships the real score and media rather than failing the whole
  // request over the one non-essential part.
  const review = await generateApeuniReview(
    score,
    image.base64,
    image.mimeType,
    audio.base64,
    audio.mimeType
  ).catch(() => null);

  return NextResponse.json({
    audioBase64: audio.base64,
    audioMimeType: audio.mimeType,
    imageBase64: image.base64,
    imageMimeType: image.mimeType,
    score,
    review,
  });
}
