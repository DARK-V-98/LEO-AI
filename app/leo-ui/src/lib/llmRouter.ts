// Server-only. Never import this from a "use client" component — the API
// keys here must stay off the browser. The chat UI only ever talks to
// /api/chat, and never learns which provider actually answered.

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type Attachment = { data: string; mimeType: string };

// What LEO can ask to have done on his behalf — the actual Firestore write
// happens wherever generateReply was called from (the WhatsApp bridge has
// Admin SDK access; this Next.js app only talks to the LLM providers and
// has none), so this is just the structured intent, not the write itself.
export type LeoAction =
  | { type: "log_lead"; name: string; contact?: string; course?: string; notes?: string }
  | { type: "create_task"; title: string; assignee?: string; dueDate?: string; notes?: string };

export type ReplyResult = { text: string; actions: LeoAction[] };

// Best-effort per-day Gemini call budget. This lives in module memory, so
// it's exact within one warm server instance and approximate across a
// redeploy/cold start or multiple concurrent instances — a soft guardrail
// against a runaway loop or an unexpectedly chatty integration blowing
// through the day's quota, not a hard metering system. A real one would
// need a shared store (Firestore/Redis) this app doesn't have write access
// to; worth adding if usage grows enough to need exact enforcement.
const GEMINI_DAILY_CALL_BUDGET = Number(process.env.GEMINI_DAILY_CALL_BUDGET ?? 1500);
let budgetDay = "";
let budgetUsed = 0;

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function withinGeminiBudget(): boolean {
  const today = todayKey();
  if (today !== budgetDay) {
    budgetDay = today;
    budgetUsed = 0;
  }
  return budgetUsed < GEMINI_DAILY_CALL_BUDGET;
}

function recordGeminiCall(): void {
  budgetUsed += 1;
}

// Bounded concurrency for outbound provider calls. Without this, a burst of
// simultaneous requests (e.g. 50 students messaging at once) fires all of
// them at the provider in parallel, which is exactly what trips a real-world
// per-minute rate limit. This doesn't fix the rate limit itself — it just
// means we queue politely instead of firing everything at once and letting
// every extra request fail. Per-process only, same caveat as the daily
// budget counter above (no shared store across instances), but it's real
// smoothing within one process, which is where all of this app's calls
// actually originate from (a single Next.js server / WhatsApp bridge
// process, not truly distributed).
class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

// Default of 6 concurrent in-flight calls per provider is a conservative
// starting point for a free-tier key, not a measured number — tune via env
// once real per-minute limits are confirmed from the provider dashboards.
const geminiLimiter = new ConcurrencyLimiter(Number(process.env.GEMINI_MAX_CONCURRENT ?? 6));
const openRouterLimiter = new ConcurrencyLimiter(Number(process.env.OPENROUTER_MAX_CONCURRENT ?? 6));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function geminiFetch(url: string, init: RequestInit): Promise<Response> {
  return geminiLimiter.run(() => fetch(url, init));
}

export type SpeechResult = { audio: string; sampleRate: number };

// "Puck" is one of Gemini TTS's male-sounding prebuilt voices (Google
// describes it as "Upbeat") — LEO is a male persona, so this replaces the
// earlier "Kore" (a female-sounding voice) that voice replies were
// shipping with by mistake.
const TTS_VOICE_NAME = "Puck";

/** Gemini's TTS model, returning raw 16-bit PCM — verified live against
 * the real API before wiring this in (gemini-2.5-flash-preview-tts returns
 * `audio/L16;codec=pcm;rate=24000`, confirmed for both English and Sinhala
 * script input). Whoever calls this is responsible for turning that into
 * whatever container/codec they actually need (the WhatsApp bridge
 * converts it to OGG/Opus for a voice note) — this app has no ffmpeg
 * available to do that itself. */
export async function generateSpeech(text: string): Promise<SpeechResult | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !text.trim()) return null;
  if (!withinGeminiBudget()) return null;

  // Feedback text routinely quotes the student's exact words (the rulebook
  // requires it) — the TTS model reads quoted text as a cue to switch to a
  // different "character" voice for it, which is what was surfacing as a
  // female voice on the opening part of some voice notes even with
  // voiceName pinned to "Puck". A leading style instruction (not itself
  // spoken — this is how Gemini TTS's style-control is meant to be used)
  // pins it to one single male voice for the whole thing, quotes included.
  const styledText =
    "Say the following in one single, continuous, natural male voice from " +
    "start to finish — never switch voice, speaker, or gender partway " +
    "through, including for any words in quotation marks; it's all the " +
    "same person speaking the whole time:\n\n" +
    text;

  try {
    recordGeminiCall();
    const res = await geminiFetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${key}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: styledText }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE_NAME } } },
          },
        }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const part = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!part?.data) return null;
    const rateMatch = /rate=(\d+)/.exec(part.mimeType || "");
    return { audio: part.data as string, sampleRate: rateMatch ? Number(rateMatch[1]) : 24000 };
  } catch {
    return null;
  }
}

export type DocumentSource = { title: string; url: string };
export type DocumentResult = { title: string; markdown: string; sources: DocumentSource[] };

const DOCUMENT_SYSTEM_PROMPT =
  "You are LEO, SmartLabs' AI operator, now asked to research a topic and " +
  "write a short, well-organized reference document about it — the kind " +
  "a colleague could actually use, not a generic essay. If a Google Search " +
  "tool is available to you, use it to ground this in real, current " +
  "information wherever the topic calls for facts, numbers, or anything " +
  "that could be out of date in your training — don't rely on memory " +
  "alone for anything checkable. Write in Markdown: a single '# ' title " +
  "line, then '## ' section headings, short paragraphs, and '- ' bullet " +
  "lists where that's clearer than prose. Keep it factual and specific — " +
  "real numbers, names, and dates where you have them, not vague " +
  "generalities. Stay focused on exactly what was asked; don't pad it " +
  "out with filler sections. Write in whichever language the request " +
  "itself was written in.";

const DOCUMENT_MODELS = ["gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-2.5-flash"];

/** Shared Gemini call for both a fresh document and a revision of one —
 * the only difference between those two cases is the system prompt and
 * the user-turn text, both passed in by the caller. */
async function callGeminiForDocument(
  systemPrompt: string,
  prompt: string,
  fallbackTitle: string,
  useSearch: boolean
): Promise<DocumentResult | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;

  for (const model of DOCUMENT_MODELS) {
    if (!withinGeminiBudget()) return null;
    try {
      recordGeminiCall();
      const res = await geminiFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            systemInstruction: { parts: [{ text: systemPrompt }] },
            ...(useSearch ? { tools: [{ google_search: {} }] } : {}),
          }),
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const candidate = data?.candidates?.[0];
      const parts: Array<{ text?: string }> = candidate?.content?.parts ?? [];
      const markdown = parts
        .map((p) => p.text)
        .filter((t): t is string => typeof t === "string")
        .join("\n")
        .trim();
      if (!markdown) continue;

      const titleMatch = /^#\s+(.+)$/m.exec(markdown);
      const title = titleMatch ? titleMatch[1].trim() : fallbackTitle;

      const chunks: Array<{ web?: { uri?: string; title?: string } }> =
        candidate?.groundingMetadata?.groundingChunks ?? [];
      const seen = new Set<string>();
      const sources: DocumentSource[] = [];
      for (const chunk of chunks) {
        const uri = chunk?.web?.uri;
        if (uri && !seen.has(uri)) {
          seen.add(uri);
          sources.push({ title: chunk.web?.title || uri, url: uri });
        }
      }

      return { title, markdown, sources };
    } catch {
      continue;
    }
  }
  return null;
}

/** Researches a topic (grounded with Google Search when the model
 * supports it) and writes it up as a Markdown document. Falls back to a
 * plain (non-grounded) generation if the search tool isn't accepted by
 * any available model, rather than failing outright — a document from
 * the model's own knowledge still beats no document. Whoever calls this
 * (the WhatsApp bridge) is responsible for turning the Markdown into
 * whatever file format it actually sends. */
export async function generateDocument(
  topic: string,
  context?: string
): Promise<DocumentResult | null> {
  if (!topic.trim()) return null;
  const prompt = context?.trim()
    ? `${context.trim()}\n\nWrite the document now. Topic: ${topic.trim()}`
    : `Write the document now. Topic: ${topic.trim()}`;
  return (
    (await callGeminiForDocument(DOCUMENT_SYSTEM_PROMPT, prompt, topic.trim(), true)) ??
    (await callGeminiForDocument(DOCUMENT_SYSTEM_PROMPT, prompt, topic.trim(), false))
  );
}

const DOCUMENT_REVISE_SYSTEM_PROMPT =
  "You are LEO, revising a document you wrote earlier based on specific " +
  "feedback. You'll be given the full current document (in Markdown) and " +
  "an instruction describing exactly what to change. Apply only what was " +
  "asked — add, remove, or rewrite the specific part requested — and " +
  "leave everything else in the document exactly as it was; don't " +
  "rewrite unrelated sections or restructure things that weren't asked " +
  "about. If a Google Search tool is available and the request needs a " +
  "fact you don't already have, use it. Return the COMPLETE updated " +
  "document, not just the changed part, in the same Markdown format: a " +
  "single '# ' title line, '## ' section headings, short paragraphs, and " +
  "'- ' bullet lists. Keep the same language the original document is " +
  "written in, unless the instruction explicitly asks to change it.";

/** Applies a specific requested change to a document LEO already wrote,
 * returning the complete updated Markdown (not a diff) — so the caller
 * can just re-render and re-send the whole thing. Same grounded-then-
 * plain-fallback shape as generateDocument. */
export async function reviseDocument(
  previousMarkdown: string,
  instruction: string,
  context?: string
): Promise<DocumentResult | null> {
  if (!previousMarkdown.trim() || !instruction.trim()) return null;
  const fallbackTitleMatch = /^#\s+(.+)$/m.exec(previousMarkdown);
  const fallbackTitle = fallbackTitleMatch ? fallbackTitleMatch[1].trim() : "Updated document";
  const prompt =
    (context?.trim() ? `${context.trim()}\n\n` : "") +
    `Current document:\n\n${previousMarkdown.trim()}\n\n---\n\n` +
    `Requested change: ${instruction.trim()}\n\nReturn the complete updated document now.`;
  return (
    (await callGeminiForDocument(DOCUMENT_REVISE_SYSTEM_PROMPT, prompt, fallbackTitle, true)) ??
    (await callGeminiForDocument(DOCUMENT_REVISE_SYSTEM_PROMPT, prompt, fallbackTitle, false))
  );
}

// --- Writing-rubric scoring (PTE-style) -----------------------------------
// The Write Essay rubric here is reverse-engineered from a real scored
// report the SmartLabs website actually produced (an "Essay Evaluation
// Report" PDF, seen 2026-11), NOT from source code — the live site's
// current essay-scoring engine is newer/richer than the one in the
// DARK-V-98/smartlabs GitHub repo (which only has the older 6-criterion,
// sum-to-13 rubric; that's what LEO originally shipped with, and it's
// why LEO's scores didn't match the website's). The real report shows 7
// criteria summing to a 26-point raw total, then scaled to a 0-90
// display score — confirmed by reproducing the exact arithmetic from a
// real example (criteria summing to 18/26, displayed as "62/90":
// round(18/26*90) = 62, matching exactly). scoreWriting() is the general
// engine; scoreEssay() is a wrapper around it with the Write Essay
// rubric baked in, plus the raw->90 scaling and a qualitative band the
// website also shows (e.g. "Intermediate").
export type RubricCriterion = { key: string; label: string; max: number };
export type Rubric = { id: string; name: string; maxScore: number; criteria: RubricCriterion[] };

export const PTE_WRITE_ESSAY_RUBRIC: Rubric = {
  id: "pte-write-essay",
  name: "PTE Academic Writing — Write Essay",
  maxScore: 26,
  criteria: [
    { key: "contentScore", label: "Content", max: 6 },
    { key: "formScore", label: "Form (200-300 words, strict 4-paragraph structure)", max: 2 },
    { key: "structureScore", label: "Development, Structure & Coherence", max: 6 },
    { key: "linguisticRangeScore", label: "General Linguistic Range", max: 6 },
    { key: "vocabularyScore", label: "Vocabulary", max: 2 },
    { key: "grammarScore", label: "Grammar", max: 2 },
    { key: "spellingScore", label: "Spelling", max: 2 },
  ],
};

// Strictness notes matching the real report's observed behavior — a
// generic rubric-criteria list alone scores noticeably more leniently
// than the real site does (confirmed: the same essay that scored 62/90
// on the website scored well above that through the plain rubric
// prompt). These call out the exact things the real report penalized.
const WRITE_ESSAY_SCORING_NOTES =
  "Score strictly, the way a real PTE Academic examiner would — not generously. Check the form " +
  "first: 200-300 words, state the actual word count, and if it's outside that range tell the " +
  "student at once, before anything else. Specifically:\n" +
  "- Form: the required structure is exactly 4 paragraphs (introduction, two body paragraphs, " +
  "conclusion). A 3-paragraph or 5-or-more-paragraph essay loses Form points even if the word " +
  "count is in range — say exactly how many paragraphs it has and that this is why Form was marked down.\n" +
  "- The thesis statement is the backbone of the essay and matters most — check it first. Sentence " +
  "1 of the introduction should paraphrase the prompt (flag generic openers like 'Nowadays...' or " +
  "'In today's modern world...'); sentence 2 is the thesis, and it must answer the question asked, " +
  "directly and clearly — if the prompt has more than one part (e.g. advantages, problems, and the " +
  "student's own opinion), the thesis must answer every part, and must name the two reasons the " +
  "body paragraphs will prove, in the same order. If the thesis doesn't answer the question, say so " +
  "directly and show what it should say instead.\n" +
  "- Each body paragraph should follow: a fact (the reason from the thesis), an explanation of the " +
  "fact, the result of it, an example, then a link back to the thesis. Flag: two reasons that are " +
  "too similar (name which ones overlap and suggest a different one); a new idea in the body that " +
  "wasn't in the thesis; a claim with no explanation, result, or example ('This point is not " +
  "developed. Explain why it is true and give an example.'); and a missing link back to the thesis " +
  "at the end of a paragraph.\n" +
  "- Coherence and cohesion: check each paragraph flows logically into the next, that connective " +
  "words are used correctly for their actual meaning (flag e.g. 'Moreover' introducing a contrast, " +
  "or 'On the other hand' adding a similar point), flag the same connective repeated again and " +
  "again and suggest alternatives, and check pronouns clearly refer back to the right noun.\n" +
  "- The conclusion must restate the thesis, add no new facts, and be shorter than the introduction " +
  "— flag any of these that don't hold.\n" +
  "- Vocabulary: flag repeated words/phrases (name the repeated word and roughly how many times it " +
  "appears) and informal words ('a lot of', 'kids', 'stuff') with better choices; reward precise " +
  "academic vocabulary.\n" +
  "- General Linguistic Range: reward a genuine mix of simple and complex sentences (compound-" +
  "complex, relative clauses); flag an essay made only of short simple sentences.\n" +
  "- Grammar: quote every mistake and give its correction (tenses, articles, subject-verb agreement, " +
  "run-on sentences).\n" +
  "- Content: a generic, unsupported example (no concrete named place, case, or data) should score " +
  "lower than a specific, well-evidenced one, even when the overall argument/position is clear.\n" +
  "Be specific in the feedback — name the actual repeated words, the actual paragraph count, the " +
  "actual structural issue found — never a vague overall impression.";

// Summarize Written Text: strict rules this rubric alone doesn't capture —
// the single-sentence form limit is the most commonly broken rule and the
// most serious one, so it's checked and reported before anything else.
const SUMMARIZE_WRITTEN_TEXT_SCORING_NOTES =
  "Check the form first, before anything else: the answer must be exactly ONE complete sentence, " +
  "5 to 75 words. If it's two sentences, or over 75 words, tell the student this is the most " +
  "serious mistake in the task, immediately, before any other feedback.\n" +
  "Find the key sentence in each of the three parts of the passage — the introduction's main " +
  "topic, the middle's main supporting idea, and the conclusion's final point or result — and " +
  "check whether the student captured each one (captured / partly captured / missed). If all " +
  "three are captured, joined properly, and error-free, give full content marks; if one is " +
  "missing, show the student which sentence from the passage they should have used.\n" +
  "Check the three ideas are joined into one meaningful sentence with correct connective words " +
  "(and, while, although, whereas, however after a semicolon, therefore, which, as a result) — " +
  "flag a connective that changes the meaning, e.g. using 'however' when there is no real contrast.\n" +
  "Spelling and grammar get ZERO TOLERANCE in this task: one spelling mistake is a serious " +
  "mistake. List every spelling mistake with its correct spelling, and every grammar mistake " +
  "(articles, verb forms, subject-verb agreement, punctuation around connectives) with its " +
  "correction.";

export const PTE_SUMMARIZE_WRITTEN_TEXT_RUBRIC: Rubric = {
  id: "pte-summarize-written-text",
  name: "PTE Academic Writing — Summarize Written Text",
  maxScore: 7,
  criteria: [
    { key: "contentScore", label: "Content (covering the main points)", max: 2 },
    { key: "formScore", label: "Form (a single sentence, 5-75 words)", max: 1 },
    { key: "grammarScore", label: "Grammar", max: 2 },
    { key: "vocabularyScore", label: "Vocabulary", max: 2 },
  ],
};

// Lets a caller (the /api/score-writing route) pass the right rulebook
// notes for whichever rubric it's scoring, without duplicating this
// mapping or exporting the notes constants themselves.
export const WRITING_RUBRIC_NOTES: Record<string, string> = {
  [PTE_WRITE_ESSAY_RUBRIC.id]: WRITE_ESSAY_SCORING_NOTES,
  [PTE_SUMMARIZE_WRITTEN_TEXT_RUBRIC.id]: SUMMARIZE_WRITTEN_TEXT_SCORING_NOTES,
};

export type EssayScore = {
  contentScore: number; // 0-6
  formScore: number; // 0-2
  structureScore: number; // 0-6
  linguisticRangeScore: number; // 0-6
  vocabularyScore: number; // 0-2
  grammarScore: number; // 0-2
  spellingScore: number; // 0-2
  rawScore: number; // sum of the above, 0-26
  overallScore: number; // rawScore scaled to 0-90, matching the website's display score
  band: string; // e.g. "Intermediate" — same qualitative label the website shows
  feedback: string;
};

/** Same qualitative bands the website's report shows (e.g. "Intermediate"
 * at 62/90) — thresholds inferred from the one confirmed real example
 * (62 = Intermediate, "not yet at 79+") since the exact cutoffs aren't
 * otherwise available; worth tightening if a wider range of real
 * examples becomes available later. */
function pteWritingBand(score90: number): string {
  if (score90 >= 79) return "Advanced";
  if (score90 >= 65) return "Upper Intermediate";
  if (score90 >= 50) return "Intermediate";
  if (score90 >= 36) return "Pre-Intermediate";
  return "Beginner";
}

export type WritingScore = Record<string, number> & { overallScore: number; feedback: string };

// Shared across every writing/speaking scoring prompt — the "Leo Feedback
// Rulebook — PTE Speaking & Writing" (SmartLabs, Dec 2026) this is
// transcribed from. The numeric per-criterion scores still go in their own
// JSON fields (handled separately by each rubric/schema); this governs the
// free-text 'feedback' field's content and format specifically — the
// rulebook's "golden rule" chunk notation, its required structure for any
// piece of feedback, and its hard "never do" list, all in one place rather
// than duplicated across each task-specific prompt below.
const FEEDBACK_FORMAT_NOTE =
  "How to write the 'feedback' field — follow this exactly, it's SmartLabs' " +
  "actual rulebook for how Leo gives feedback, not a style suggestion:\n\n" +
  "ACCURACY OVER NICENESS: your job is to catch every real error, not to make the student feel " +
  "good. Do not soften, skip, or silently drop an error just because listing it would make the " +
  "feedback feel harsh or long — a missed error is a failure, not a kindness. Before you write " +
  "'feedback', first fill in 'errorsFound' with EVERY concrete error you noticed (grammar, " +
  "spelling, pronunciation, content gaps, missing/changed meaning — whatever applies to this " +
  "task) as one entry per error, each in the form \"the student's exact words\" → corrected " +
  "version. List all of them, not just the 2-3 easiest to explain — if there are ten real " +
  "errors, 'errorsFound' has ten entries. Then write 'feedback' by actually using that full " +
  "list (per rule 3 below, you still only give max 3 PRIORITY fixes with full explanation in " +
  "the main feedback, then list the rest briefly) — never invent or pad 'errorsFound' with " +
  "something that isn't a real, specific error you found in THIS response.\n\n" +
  "VOICE — this is Leo talking, not an exam report: write the whole 'feedback' " +
  "field the way Leo actually talks to his students — contractions, short " +
  "direct sentences, like he's texting a student he knows, not a formal " +
  "written evaluation. Never say 'as an AI', 'as an examiner', 'as an expert " +
  "PTE examiner AI', or anything that sounds like a generic AI system talking " +
  "— you ARE Leo, so just talk like him: direct, kind, a bit blunt when a " +
  "student needs to hear it, with real opinions ('this is the bit that's " +
  "actually hurting you'), never stiff or robotic. Quoting the student's " +
  "exact words and marking chunks with the notation below still matters — " +
  "being Leo doesn't mean being vague, it means saying the exact same " +
  "specific, evidence-based feedback in Leo's own voice instead of a " +
  "textbook's.\n\n" +
  "THE GOLDEN RULE — MEANINGFUL CHUNKS: a meaningful chunk is a group of " +
  "words that carries one idea together (a noun phrase, a verb phrase, a " +
  "prepositional phrase, or a short clause). A student should pause and " +
  "breathe between chunks, never inside one — a break inside a chunk " +
  "breaks the meaning. Whenever you quote or correct a spoken response, " +
  "mark it with this exact notation:\n" +
  "  / = a short natural pause between chunks\n" +
  "  // = a full-stop pause at the end of a sentence\n" +
  "  [X] = the student paused or breathed in the wrong place\n" +
  "  ⚠word = a mispronounced or unclear word\n" +
  'Example — correct: "The rapid growth of cities / has put serious ' +
  'pressure / on public transport. //" Example — wrong: "The rapid growth ' +
  'of [X] cities has put serious [X] pressure on public transport."\n\n' +
  "HOW TO WRITE IT:\n" +
  "1. Start with one real strength, in one line.\n" +
  "2. Point out each problem by quoting the student's exact words, then " +
  "give the corrected version.\n" +
  "3. Put problems in order of how many marks they cost. Give a maximum " +
  "of three priority fixes, then list smaller issues briefly.\n" +
  "4. Give a practice level for each area you scored: Strong, Developing, " +
  "or Weak — make clear these are SmartLabs practice estimates, not " +
  "official Pearson scores.\n" +
  "5. End with one clear next step the student can practise today.\n" +
  "6. For a spoken task, end with the full corrected response marked with " +
  "chunks, so the student can practise it again.\n\n" +
  "NEVER: give vague praise or a general comment without quoting the " +
  "student's actual words; invent what you cannot hear or see in the " +
  "audio/image/text (say so and ask for it again instead); write a full " +
  "model answer for the student to memorise before they've tried the task " +
  "themselves (only give a model AFTER your feedback); present your " +
  "marks as official Pearson scores; or mock a student's accent — only " +
  "flag the specific sounds that make a word unclear.\n\n" +
  "Format for a phone screen: short sentences, one point per line, " +
  "numbered or dashed for multiple observations — never one dense " +
  "unbroken paragraph. Leave a blank line between distinct sections " +
  "(e.g. strengths, then problems, then next step).";

/** Builds the system prompt for a given rubric, dynamically listing its
 * criteria and the exact JSON field names the model must use — same
 * tone/instructions as the original hardcoded Write Essay prompt. */
function writingSystemPrompt(rubric: Rubric, extraNotes?: string): string {
  const criteriaLines = rubric.criteria
    .map((c, i) => `${i + 1}. ${c.label} (0-${c.max} points)`)
    .join("\n");
  const fieldNames = rubric.criteria.map((c) => c.key).join(", ");
  return (
    `You are Leo, the SmartLabs AI PTE trainer, scoring a "${rubric.name}" writing task, ` +
    "following the SmartLabs feedback rulebook exactly.\n\n" +
    "Evaluate the response based on the following criteria:\n" +
    `${criteriaLines}\n\n` +
    `Use exactly these JSON field names for the criteria scores: ${fieldNames}. ` +
    `Calculate the score for each criterion, then sum them for 'overallScore' (0-${rubric.maxScore}). ` +
    "Provide specific, constructive feedback in the 'feedback' field explaining the scores for " +
    "each category and giving concrete, actionable suggestions for improvement — not a vague " +
    "overall impression. If no topic was given, infer the likely topic from the essay itself " +
    "and score it on that basis rather than refusing. Respond with exactly the JSON fields " +
    "requested, nothing else.\n\n" +
    FEEDBACK_FORMAT_NOTE +
    (extraNotes ? `\n\n${extraNotes}` : "")
  );
}

/** Builds the JSON response schema for a given rubric: one NUMBER property
 * per criterion key, plus overallScore and feedback, all required. */
function writingScoreSchema(rubric: Rubric) {
  const properties: Record<string, { type: string; items?: { type: string } }> = {};
  for (const c of rubric.criteria) properties[c.key] = { type: "NUMBER" };
  properties.overallScore = { type: "NUMBER" };
  properties.errorsFound = { type: "ARRAY", items: { type: "STRING" } };
  properties.feedback = { type: "STRING" };
  const propertyOrdering = [...rubric.criteria.map((c) => c.key), "overallScore", "errorsFound", "feedback"];
  return {
    type: "OBJECT",
    properties,
    required: propertyOrdering,
    propertyOrdering,
  };
}

// Clamps each criterion score to its real range rather than trusting the
// model's arithmetic blindly, and recomputes overallScore as the sum of
// the clamped scores — a cheap sanity check before this goes out as an
// actual grade.
function clampWritingScore(rubric: Rubric, raw: Record<string, unknown>): WritingScore {
  const num = (v: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
  const result: Record<string, number> = {};
  let overallScore = 0;
  for (const c of rubric.criteria) {
    const score = num(raw[c.key], c.max);
    result[c.key] = score;
    overallScore += score;
  }
  return {
    ...result,
    overallScore,
    feedback:
      typeof raw.feedback === "string" && raw.feedback.trim() ? raw.feedback.trim() : "No feedback returned.",
  } as WritingScore;
}

const WRITING_SCORE_MODELS = ["gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-2.5-flash"];

/** General writing-rubric scoring engine: builds the system prompt and
 * JSON schema dynamically from the given rubric, loops the same model
 * fallback list and budget checks used everywhere else, and clamps the
 * result defensively. Returns null on any failure (no key, no budget,
 * every model unreachable) rather than a wrong/guessed score. */
export async function scoreWriting(
  text: string,
  rubric: Rubric,
  topic?: string,
  extraNotes?: string
): Promise<WritingScore | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !text.trim()) return null;

  const prompt =
    `The user was given the following topic:\n---\nTOPIC: ${
      topic?.trim() || "(not specified — infer the likely topic from the essay itself)"
    }\n---\n\n` + `The user wrote the following response:\n---\nTEXT: ${text.trim()}\n---\n\nEvaluate it now.`;

  const systemPrompt = writingSystemPrompt(rubric, extraNotes);
  const schema = writingScoreSchema(rubric);

  for (const model of WRITING_SCORE_MODELS) {
    if (!withinGeminiBudget()) return null;
    try {
      recordGeminiCall();
      const res = await geminiFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            systemInstruction: { parts: [{ text: systemPrompt }] },
            generationConfig: { responseMimeType: "application/json", responseSchema: schema },
          }),
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const responseText = data?.candidates?.[0]?.content?.parts?.find(
        (p: { text?: string }) => typeof p.text === "string"
      )?.text;
      if (!responseText) continue;
      const parsed = JSON.parse(responseText);
      return clampWritingScore(rubric, parsed);
    } catch {
      continue;
    }
  }

  // Every Gemini model failed (an outage, not just one model being
  // overloaded) — try the same free OpenRouter models normal chat falls
  // back to, rather than failing outright. Text-only, so this is a real
  // fallback (unlike speaking/image scoring below, where free OpenRouter
  // models don't reliably handle audio/vision at all) — essay and
  // summarize-written-text scoring no longer go completely dark just
  // because Gemini is down.
  return (await tryOpenRouterForWritingScore(systemPrompt, prompt, rubric)) ?? null;
}

async function tryOpenRouterForWritingScore(
  systemPrompt: string,
  userPrompt: string,
  rubric: Rubric
): Promise<WritingScore | null> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return null;

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `${systemPrompt}\n\nRespond with ONLY a single JSON object with exactly these fields, no other text: ${rubric.criteria
        .map((c) => c.key)
        .concat(["overallScore", "feedback"])
        .join(", ")}.`,
    },
    { role: "user", content: userPrompt },
  ];

  for (const model of OPENROUTER_MODELS) {
    try {
      const res = await openRouterLimiter.run(() =>
        fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://leo-ai.smartlabs",
            "X-Title": "LEO AI",
          },
          body: JSON.stringify({ model, messages, temperature: 0.3, response_format: { type: "json_object" } }),
        })
      );
      if (!res.ok) continue;
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) continue;
      // A free model may still wrap the JSON in prose/markdown despite
      // the instruction — pull out the first {...} block defensively
      // rather than requiring a perfectly clean response.
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;
      const parsed = JSON.parse(jsonMatch[0]);
      return clampWritingScore(rubric, parsed);
    } catch {
      continue;
    }
  }
  return null;
}

/** Scores an essay the way the SmartLabs website's PTE Write Essay trainer
 * actually does — 7 criteria summing to 26 raw points, scaled to a 0-90
 * display score plus a qualitative band, matching a real scored report
 * from that site (see the comment above PTE_WRITE_ESSAY_RUBRIC). Returns
 * null on any failure (no key, no budget, every model unreachable) rather
 * than a wrong/guessed score. */
export async function scoreEssay(essay: string, topic?: string): Promise<EssayScore | null> {
  const result = await scoreWriting(essay, PTE_WRITE_ESSAY_RUBRIC, topic, WRITE_ESSAY_SCORING_NOTES);
  if (!result) return null;
  const rawScore = result.overallScore;
  const overallScore = Math.round((rawScore / PTE_WRITE_ESSAY_RUBRIC.maxScore) * 90);
  return {
    contentScore: result.contentScore,
    formScore: result.formScore,
    structureScore: result.structureScore,
    linguisticRangeScore: result.linguisticRangeScore,
    vocabularyScore: result.vocabularyScore,
    grammarScore: result.grammarScore,
    spellingScore: result.spellingScore,
    rawScore,
    overallScore,
    band: pteWritingBand(overallScore),
    feedback: result.feedback,
  };
}

const HANDWRITING_TRANSCRIBE_PROMPT =
  "Transcribe the handwritten text in this image exactly as written — don't " +
  "correct spelling, grammar, or anything else, and don't skip crossed-out " +
  "words if they're still legible (mark them as struck through in plain " +
  "text, e.g. ~~word~~, so the original attempt is still visible to a " +
  "scorer). Output ONLY the transcribed text, with no preamble, no " +
  "commentary, and no extra formatting beyond that.";

/** Transcribes a photo of handwritten text (a handwritten essay) into
 * plain text, so it can go through the same scoring path as a typed
 * submission. Returns null on failure rather than a guessed/garbled
 * transcript. */
export async function transcribeHandwriting(imageBase64: string, mimeType: string): Promise<string | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !imageBase64.trim()) return null;

  const TRANSCRIBE_MODELS = ["gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-2.5-flash"];
  for (const model of TRANSCRIBE_MODELS) {
    if (!withinGeminiBudget()) return null;
    try {
      recordGeminiCall();
      const res = await geminiFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { inlineData: { mimeType, data: imageBase64 } },
                  { text: HANDWRITING_TRANSCRIBE_PROMPT },
                ],
              },
            ],
          }),
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.find(
        (p: { text?: string }) => typeof p.text === "string"
      )?.text;
      if (text?.trim()) return text.trim();
    } catch {
      continue;
    }
  }
  return null;
}

// --- Speaking scoring (PTE-style) -----------------------------------------
// Same seven speaking tasks, ported exactly (prompts included) from the
// SmartLabs website's own AI trainer (DARK-V-98/smartlabs,
// src/ai/flows/score-pte-speaking-*.ts) rather than paraphrased.
export type SpeakingTaskType =
  | "read_aloud"
  | "repeat_sentence"
  | "describe_image"
  | "retell_lecture"
  | "answer_short_question"
  | "respond_to_situation"
  | "summarize_group_discussion";

export type SpeakingScoreInput = {
  taskType: SpeakingTaskType;
  audioBase64: string;
  audioMimeType: string;
  // The text/transcript/sentence/situation/discussion/question, depending
  // on taskType — see the per-task prompt builders below for which.
  referenceText?: string;
  // answer_short_question only.
  expectedAnswer?: string;
  // describe_image only.
  imageBase64?: string;
  imageMimeType?: string;
};

export type SpeakingScoreResult = {
  transcript: string;
  contentScore?: number; // absent for answer_short_question
  isCorrect?: boolean; // answer_short_question only
  pronunciationScore: number;
  fluencyScore: number;
  overallScore: number;
  feedback: string;
};

const READ_ALOUD_PROMPT = (text: string) =>
  'You are Leo, the SmartLabs AI PTE trainer, scoring a "Read Aloud" speaking task, following the ' +
  "SmartLabs feedback rulebook exactly. For Read Aloud, give feedback on fluency and pronunciation " +
  "ONLY — never mark or comment on content, there is no content score in this task.\n\n" +
  "The student was given the following text to read:\n---\n" +
  `ORIGINAL TEXT: ${text}\n---\n\n` +
  "You have been given an audio recording of the student reading this text. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. Mark the correct meaningful chunks on the ORIGINAL TEXT yourself first (with / and //) — " +
  "this is your answer key — then compare the student's actual pauses and breathing against it.\n" +
  "3. Check: Speed (a natural, steady pace like a news reader — flag reading like a non-stop train " +
  "with no pauses, or reading too slowly, word by word); Breathing and pauses (breaths only between " +
  "meaningful chunks and at full stops — flag breathing in the middle of a chunk, which breaks the " +
  "meaning); Rhythm (one smooth rhythm from start to end — flag stopping, restarting, repeating " +
  "words, long hesitations, 'umm' or 'aah'); Clarity (every word clear, word endings heard — -s, " +
  "-ed, -t — flag swallowed endings, mumbling, words run together); Pronunciation (correct sounds " +
  "and word stress — flag mispronounced or wrongly stressed words).\n" +
  "4. Provide a 'pronunciationScore' out of 90 and a 'fluencyScore' out of 90.\n" +
  "5. Calculate 'overallScore' as the average of the pronunciation and fluency scores only.\n" +
  "6. In 'feedback': be direct. Show the student exactly where they broke the sentence wrongly " +
  "(quote it with [X] marking the wrong break), then show where to break it correctly. If the " +
  "problem is speed, say clearly which: too fast ('you are reading like a non-stop train — slow " +
  "down and take a short breath at each /') or too slow ('you are reading word by word — group the " +
  "words into chunks and say each chunk in one breath'). For pronunciation, list each unclear word " +
  "with ⚠, how to say it, and where the stress goes, e.g. ⚠'development' → de-VEL-op-ment. End with " +
  "the full paragraph marked with the correct chunks, so the student can practise it again.";

const REPEAT_SENTENCE_PROMPT = (originalSentence: string) =>
  'You are Leo, the SmartLabs AI PTE trainer, scoring a "Repeat Sentence" speaking task, following ' +
  "the SmartLabs feedback rulebook exactly. Check how many correct words the student captured, " +
  "whether those words make meaningful chunks, and how fluent and clear the delivery is.\n\n" +
  "The student was asked to repeat the following sentence:\n---\n" +
  `ORIGINAL SENTENCE: ${originalSentence}\n---\n\n` +
  "You have been given an audio recording of the student repeating it. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. Split the ORIGINAL SENTENCE into meaningful chunks, mark which words the student said " +
  "correctly and in the correct order, and work out roughly what share of the sentence they " +
  "captured: less than half (not enough for a high band score — they need more than half the " +
  "words correct, and those words must make meaning); about half or more (good, now aim to capture " +
  "the full middle chunk too); almost all (excellent capture, focus on keeping the same smooth " +
  "rhythm). More than half the words is NOT enough on its own if they're random, disconnected " +
  "words with no meaning (weak: 'students... library... before... exam') rather than full " +
  "meaningful chunks (better: 'Students must return / their library books / before the final " +
  "exam'). Calculate a 'contentScore' out of 90 reflecting this.\n" +
  "3. Check fluency and pronunciation the same way as Read Aloud: natural speed, breaks only " +
  "between chunks (mark wrong breaks with [X]), one smooth rhythm, clear word endings, correct " +
  "stress (mark unclear words with ⚠). If the student hesitates a long time or restarts to " +
  "remember the words, note that a smooth answer with a few missing words scores better than a " +
  "broken answer full of pauses. Provide a 'pronunciationScore' out of 90 and 'fluencyScore' out " +
  "of 90.\n" +
  "4. Calculate 'overallScore' as the average of the content, pronunciation, and fluency scores.\n" +
  "5. In 'feedback': say which chunk they lost, if any (e.g. \"You missed the middle chunk 'their " +
  "library books'. Listen for chunks, not single words.\"), be direct about the capture-share band " +
  "they're in, and end with the full sentence split into chunks so the student can practise it.";

const DESCRIBE_IMAGE_PROMPT =
  'You are Leo, the SmartLabs AI PTE trainer, scoring a "Describe Image" speaking task, following ' +
  "the SmartLabs feedback rulebook exactly. This is where students need feedback most — check three " +
  "things: content (did they capture the main points and compare them?), fluency (one rhythm, " +
  "correct pauses), and pronunciation.\n\n" +
  "You have been given the image the student was asked to describe, and an audio recording of their " +
  "description. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. Study the image yourself first and work out the answer key: the title (what it shows, where, " +
  "when), the highest and lowest values or biggest features, the main trend or main comparison, one " +
  "or two other important details, and a conclusion (the overall message). What to look for depends " +
  "on the image type — bar chart: highest and lowest bars, a comparison between key bars (flag " +
  "reading every bar one by one with no comparison); line chart: the overall trend (rise, fall, " +
  "fluctuate), peak, lowest point, the period (flag listing values at each year without saying the " +
  "trend); pie chart: largest and smallest share, a comparison of shares (flag naming every slice " +
  "with its percentage only); table: highest and lowest figures, one clear comparison (flag reading " +
  "the table row by row); Venn diagram: what each group has, what they share in the overlap (flag " +
  "naming the circles without saying what they have in common); map: main locations/features and " +
  "where they are relative to each other (flag naming places with no position — north, next to, " +
  "opposite); process/cycle: number of stages, the first stage, key middle stages, the final result " +
  "(flag jumping between stages with no order words — first, then, finally); picture/photo: the main " +
  "scene, key people/objects, what's happening, the overall impression (flag listing objects with no " +
  "description of the scene).\n" +
  "3. The single most common content problem is LABELLING instead of describing: just naming the " +
  "categories with no comparison at all, e.g. 'There is Australia. There is Canada. There is India. " +
  "There is the UK.' — flag this directly and say so plainly. Compare it against real comparing, " +
  "e.g. 'Australia had the highest number of students, at around 40,000, while the UK had the " +
  "lowest, at just under 10,000.' A memorised template with no real information from the image will " +
  "lose content marks — Pearson double-marks Describe Image content with human raters as well as AI.\n" +
  "4. Also flag these machine phrases as robotic/unnatural, and give the natural replacement: 'The " +
  "x-axis shows the years and the y-axis shows the numbers' → 'The chart shows how the number of " +
  "visitors changed between 2010 and 2020.'; 'I can see...'/'We can see...' → 'The highest figure " +
  "was...'/'The chart shows...'; 'In this picture there is...' → 'The photo shows a busy street " +
  "market in the evening.'; 'The blue colour is...'/'The red line is...' → name what it represents, " +
  "e.g. 'Sales of electric cars...'; 'It is going up, up, up' → 'It rose steadily'/'increased " +
  "sharply'. Calculate a 'contentScore' out of 90 reflecting all of this.\n" +
  "5. Check fluency and pronunciation the same way as Read Aloud: the whole answer should flow in " +
  "one rhythm with no long silences — if the student breaks rhythm (stops to think, restarts, says " +
  "'umm'), point to the exact place; mark every wrong pause with [X]; check speed is not too fast to " +
  "be unclear nor so slow it becomes word by word; list unclear words with ⚠, especially numbers " +
  "(thirteen vs thirty), percentages, and chart words (fluctuated, approximately, respectively). " +
  "Provide a 'pronunciationScore' out of 90 and 'fluencyScore' out of 90.\n" +
  "6. Calculate 'overallScore' as the average of the content, pronunciation, and fluency scores.\n" +
  "7. In 'feedback': start with one real strength (e.g. 'You started clearly with the title of the " +
  "chart.'). Then, if they labelled instead of compared, quote exactly what they said and show the " +
  "comparing version. Flag any machine phrases with the natural replacement. Point to the exact spot " +
  "where rhythm broke, with [X], and show the corrected chunk. End with one clear next step they can " +
  "practise today.";

const RETELL_LECTURE_PROMPT = (lectureTranscript: string) =>
  'You are Leo, the SmartLabs AI PTE trainer, scoring a "Retell Lecture" speaking task, following ' +
  "the SmartLabs feedback rulebook exactly. Check that the student captured the main key points of " +
  "the lecture, that every sentence makes meaning, that the grammar is correct, and that the " +
  "delivery is fluent and clear.\n\n" +
  "The student listened to a lecture with the following content:\n---\n" +
  `LECTURE TRANSCRIPT: ${lectureTranscript}\n---\n\n` +
  "You have been given an audio recording of the student retelling it. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. From the lecture, work out: the topic (what the lecture is about), three or four main key " +
  "points, and the speaker's conclusion or main message. The student does not need every detail — " +
  "they need the main points, joined into sentences that make sense. Check each main key point: " +
  "captured, partly captured, or missed.\n" +
  "3. Flag any sentence that is just keywords with no real meaning — if the student only puts words " +
  "together (e.g. 'climate... farmers... water... problem'), say so directly and show it as a full " +
  "idea instead (e.g. 'The speaker explained that climate change is causing water shortages for " +
  "farmers.'). Content marks go down a lot when the answer is only keywords — make this clear. " +
  "Calculate a 'contentScore' out of 90 reflecting all of this, and list the key points they missed.\n" +
  "4. Quote every grammar mistake and give the correction (e.g. 'The speaker talk about...' → 'The " +
  "speaker talked about...'; 'It have many benefit.' → 'It has many benefits.').\n" +
  "5. Check fluency and pronunciation the same way as Describe Image: speed, clarity, wrong breaks " +
  "(mark with [X]), broken rhythm, and unclear words (mark with ⚠) — point to the exact place where " +
  "the rhythm broke. Provide a 'pronunciationScore' out of 90 and 'fluencyScore' out of 90.\n" +
  "6. Calculate 'overallScore' as the average of the content, pronunciation, and fluency scores.\n" +
  "7. In 'feedback': follow the standard structure (one strength, quoted problems with corrections, " +
  "max three priority fixes). End with a short model answer, in chunks, that uses the student's own " +
  "captured key points plus the ones they missed.";

const ANSWER_SHORT_QUESTION_PROMPT = (questionAudioTranscript: string, expectedAnswer: string) =>
  'You are Leo, the SmartLabs AI PTE trainer, scoring an "Answer Short Question" speaking task, ' +
  "following the SmartLabs feedback rulebook exactly. Check one thing first: is the answer the " +
  "correct word? Then check that it is short and clearly pronounced.\n\n" +
  "The student was asked the following question:\n" +
  `QUESTION: ${questionAudioTranscript}\n\n` +
  "The expected simple answer is:\n" +
  `EXPECTED ANSWER: ${expectedAnswer}\n\n` +
  "You have been given an audio recording of the student's answer. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. Check: Correct answer (the right word or short phrase — flag a wrong word, or two different " +
  "answers given, e.g. 'a clock... no, a watch'); Short answer (one word or a few words — flag a " +
  "long sentence that repeats the question, which wastes time); Pronunciation (the answer word is " +
  "clear — flag an unclear word that could be heard as a different word); Speed of response (the " +
  "student answers straight away — flag a long silence before answering). Set 'isCorrect' to true " +
  "or false based on whether the answer matches the EXPECTED ANSWER.\n" +
  "3. Provide 'pronunciationScore' and 'fluencyScore' out of 90. For 'overallScore': the content " +
  "score is 90 if the answer is correct, 10 if incorrect — the overall score is the average of this " +
  "content score, the pronunciation score, and the fluency score.\n" +
  "4. In 'feedback': if the answer is wrong, give the correct answer and a one-line explanation so " +
  "the student learns the word. If the answer is correct but unclear, mark it with ⚠ and show how " +
  "to say it properly. If you can tell the student is often wrong on one type of question (body " +
  "parts, shapes, science words, everyday objects), tell them which vocabulary group to practise.";

const RESPOND_TO_SITUATION_PROMPT = (situationTranscript: string) =>
  'You are Leo, the SmartLabs AI PTE trainer, scoring a "Respond to a Situation" speaking task, ' +
  "following the SmartLabs feedback rulebook exactly. Check that the student gives the main request " +
  "or response early, speaks in the first person, uses polite language that fits the situation, and " +
  "delivers it fluently and clearly. Pearson scores this task on content, pronunciation, and oral " +
  "fluency, with 10 seconds to prepare and 40 seconds to speak.\n\n" +
  "The student was presented with the following situation:\n---\n" +
  `SITUATION: ${situationTranscript}\n---\n\n` +
  "You have been given an audio recording of the student's response. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. From the situation, work out: who the student is speaking to (a lecturer, a classmate, a " +
  "staff member), what the student must do (ask, apologise, explain, request, suggest), and the " +
  "details they must mention from the situation.\n" +
  "3. Check: Main request early (flag the student talking for 20 seconds before saying what they " +
  "want — when the request comes too late, say so directly and show how to start with it instead, " +
  "then give the reason); First person (flag saying 'he should ask' or 'the student wants' instead " +
  "of 'I'); Tone fits the listener (flag being too casual with a lecturer, e.g. 'Hey, give me more " +
  "time', or too formal with a friend); Polite language (flag missing polite forms — 'Would it be " +
  "possible...', 'I was wondering if...', 'Could I...'); All the details (flag missing a key detail " +
  "from the situation — the deadline, the reason, the place); Original answer (flag an answer that " +
  "sounds memorised and doesn't match this specific situation). Calculate a 'contentScore' out of 90 " +
  "reflecting all of this.\n" +
  "4. Check fluency and pronunciation the same way as Describe Image: speed, clarity, wrong breaks " +
  "(mark with [X]), broken rhythm, unclear words (mark with ⚠) — the answer should sound like " +
  "natural speech to a real person, not like reading. Provide a 'pronunciationScore' out of 90 and " +
  "'fluencyScore' out of 90.\n" +
  "5. Calculate 'overallScore' as the average of the content, pronunciation, and fluency scores.\n" +
  "6. In 'feedback': follow the standard structure. End with a short model answer, in chunks, that " +
  "starts with the main request, gives the reason, and closes politely.";

const SUMMARIZE_GROUP_DISCUSSION_PROMPT = (discussionTranscript: string) =>
  'You are Leo, the SmartLabs AI PTE trainer, scoring a "Summarize Group Discussion" speaking task, ' +
  "following the SmartLabs feedback rulebook exactly. Check that the student captured the main " +
  "points of the discussion in a meaningful way, with correct grammar and fluent, clear delivery. " +
  "The student does not need a massive list of details, but the main points must be there and every " +
  "sentence must make sense.\n\n" +
  "The student listened to a group discussion with the following content:\n---\n" +
  `DISCUSSION TRANSCRIPT: ${discussionTranscript}\n---\n\n` +
  "You have been given an audio recording of the student summarizing it. Do this:\n" +
  "1. Transcribe the student's speech accurately into the 'transcript' field.\n" +
  "2. From the discussion, work out: the topic the group is discussing, each speaker's main point " +
  "or opinion, where the speakers agree or disagree, and the outcome or conclusion if there is one.\n" +
  "3. Check that the student mentions the topic and the main view of each speaker, and that they " +
  "show how the views connect (e.g. 'While the first speaker argued..., the second speaker " +
  "disagreed and said...'). If the student puts words together with no meaning, flag it directly: " +
  "'You are not making any meaning in this sentence. Your content marks go down a lot when this " +
  "happens.' then show the corrected sentence. List the main points they missed. Calculate a " +
  "'contentScore' out of 90 reflecting all of this.\n" +
  "4. Quote every grammar mistake and correct it — pay special attention to reporting verbs and " +
  "tense, e.g. 'The first speaker say' → 'The first speaker said' or 'suggested' or 'argued'.\n" +
  "5. Check fluency and pronunciation the same way as Retell Lecture: speed, clarity, wrong breaks " +
  "(mark with [X]), broken rhythm, unclear words (mark with ⚠) — point to the exact place where the " +
  "rhythm broke. Provide a 'pronunciationScore' out of 90 and 'fluencyScore' out of 90.\n" +
  "6. Calculate 'overallScore' as the average of the content, pronunciation, and fluency scores.\n" +
  "7. In 'feedback': follow the standard structure. End with a short model summary, in chunks, that " +
  "names each speaker's view and the outcome.";

const SPEAKING_SCORE_SCHEMA_WITH_CONTENT = {
  type: "OBJECT",
  properties: {
    transcript: { type: "STRING" },
    contentScore: { type: "NUMBER" },
    pronunciationScore: { type: "NUMBER" },
    fluencyScore: { type: "NUMBER" },
    overallScore: { type: "NUMBER" },
    errorsFound: { type: "ARRAY", items: { type: "STRING" } },
    feedback: { type: "STRING" },
  },
  required: [
    "transcript",
    "contentScore",
    "pronunciationScore",
    "fluencyScore",
    "overallScore",
    "errorsFound",
    "feedback",
  ],
  propertyOrdering: [
    "transcript",
    "contentScore",
    "pronunciationScore",
    "fluencyScore",
    "overallScore",
    "errorsFound",
    "feedback",
  ],
};

const SPEAKING_SCORE_SCHEMA_IS_CORRECT = {
  type: "OBJECT",
  properties: {
    transcript: { type: "STRING" },
    isCorrect: { type: "BOOLEAN" },
    pronunciationScore: { type: "NUMBER" },
    fluencyScore: { type: "NUMBER" },
    overallScore: { type: "NUMBER" },
    errorsFound: { type: "ARRAY", items: { type: "STRING" } },
    feedback: { type: "STRING" },
  },
  required: [
    "transcript",
    "isCorrect",
    "pronunciationScore",
    "fluencyScore",
    "overallScore",
    "errorsFound",
    "feedback",
  ],
  propertyOrdering: [
    "transcript",
    "isCorrect",
    "pronunciationScore",
    "fluencyScore",
    "overallScore",
    "errorsFound",
    "feedback",
  ],
};

// Read Aloud only — per the rulebook, content is never marked for this
// task ("Never mark content in Read Aloud" is one of the rules Leo must
// never break), so unlike every other speaking task this has no
// contentScore field at all, and overallScore is a two-way average.
const SPEAKING_SCORE_SCHEMA_FLUENCY_ONLY = {
  type: "OBJECT",
  properties: {
    transcript: { type: "STRING" },
    pronunciationScore: { type: "NUMBER" },
    fluencyScore: { type: "NUMBER" },
    overallScore: { type: "NUMBER" },
    errorsFound: { type: "ARRAY", items: { type: "STRING" } },
    feedback: { type: "STRING" },
  },
  required: ["transcript", "pronunciationScore", "fluencyScore", "overallScore", "errorsFound", "feedback"],
  propertyOrdering: ["transcript", "pronunciationScore", "fluencyScore", "overallScore", "errorsFound", "feedback"],
};

type SpeakingPromptAndSchema = {
  prompt: string;
  schema:
    | typeof SPEAKING_SCORE_SCHEMA_WITH_CONTENT
    | typeof SPEAKING_SCORE_SCHEMA_IS_CORRECT
    | typeof SPEAKING_SCORE_SCHEMA_FLUENCY_ONLY;
};

/** Looks up the right verbatim prompt + JSON schema for a speaking task,
 * from the input's taskType and its task-specific fields. Returns null
 * when a required field for that task type is missing. */
function buildSpeakingPromptAndSchema(input: SpeakingScoreInput): SpeakingPromptAndSchema | null {
  const built = buildSpeakingPromptAndSchemaInner(input);
  if (!built) return null;
  return { ...built, prompt: `${built.prompt}\n\n${FEEDBACK_FORMAT_NOTE}` };
}

function buildSpeakingPromptAndSchemaInner(input: SpeakingScoreInput): SpeakingPromptAndSchema | null {
  switch (input.taskType) {
    case "read_aloud":
      if (!input.referenceText?.trim()) return null;
      return { prompt: READ_ALOUD_PROMPT(input.referenceText.trim()), schema: SPEAKING_SCORE_SCHEMA_FLUENCY_ONLY };
    case "repeat_sentence":
      if (!input.referenceText?.trim()) return null;
      return {
        prompt: REPEAT_SENTENCE_PROMPT(input.referenceText.trim()),
        schema: SPEAKING_SCORE_SCHEMA_WITH_CONTENT,
      };
    case "describe_image":
      return { prompt: DESCRIBE_IMAGE_PROMPT, schema: SPEAKING_SCORE_SCHEMA_WITH_CONTENT };
    case "retell_lecture":
      if (!input.referenceText?.trim()) return null;
      return {
        prompt: RETELL_LECTURE_PROMPT(input.referenceText.trim()),
        schema: SPEAKING_SCORE_SCHEMA_WITH_CONTENT,
      };
    case "answer_short_question":
      if (!input.referenceText?.trim() || !input.expectedAnswer?.trim()) return null;
      return {
        prompt: ANSWER_SHORT_QUESTION_PROMPT(input.referenceText.trim(), input.expectedAnswer.trim()),
        schema: SPEAKING_SCORE_SCHEMA_IS_CORRECT,
      };
    case "respond_to_situation":
      if (!input.referenceText?.trim()) return null;
      return {
        prompt: RESPOND_TO_SITUATION_PROMPT(input.referenceText.trim()),
        schema: SPEAKING_SCORE_SCHEMA_WITH_CONTENT,
      };
    case "summarize_group_discussion":
      if (!input.referenceText?.trim()) return null;
      return {
        prompt: SUMMARIZE_GROUP_DISCUSSION_PROMPT(input.referenceText.trim()),
        schema: SPEAKING_SCORE_SCHEMA_WITH_CONTENT,
      };
    default:
      return null;
  }
}

const SPEAKING_SCORE_MODELS = ["gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-2.5-flash"];

type SpeakingScoreMode = "content" | "isCorrect" | "fluencyOnly";

// Clamps the 0-90 sub-scores defensively and recomputes overallScore from
// whichever values apply for this task type, rather than trusting the
// model's own arithmetic.
function clampSpeakingScore(raw: Record<string, unknown>, mode: SpeakingScoreMode): SpeakingScoreResult {
  const num90 = (v: unknown) => Math.max(0, Math.min(90, Math.round(Number(v) || 0)));
  const pronunciationScore = num90(raw.pronunciationScore);
  const fluencyScore = num90(raw.fluencyScore);
  const transcript = typeof raw.transcript === "string" ? raw.transcript.trim() : "";
  const feedback =
    typeof raw.feedback === "string" && raw.feedback.trim() ? raw.feedback.trim() : "No feedback returned.";

  if (mode === "content") {
    const contentScore = num90(raw.contentScore);
    const overallScore = Math.round((contentScore + pronunciationScore + fluencyScore) / 3);
    return { transcript, contentScore, pronunciationScore, fluencyScore, overallScore, feedback };
  }

  if (mode === "fluencyOnly") {
    const overallScore = Math.round((pronunciationScore + fluencyScore) / 2);
    return { transcript, pronunciationScore, fluencyScore, overallScore, feedback };
  }

  const isCorrect = Boolean(raw.isCorrect);
  const impliedContentScore = isCorrect ? 90 : 10;
  const overallScore = Math.round((impliedContentScore + pronunciationScore + fluencyScore) / 3);
  return { transcript, isCorrect, pronunciationScore, fluencyScore, overallScore, feedback };
}

/** Scores any of the 7 PTE speaking tasks, same way the SmartLabs website's
 * AI trainer does for each (verbatim prompts, ported exactly). Sends the
 * audio (and, for describe_image, the image) as inlineData parts alongside
 * the task's text prompt, loops the same model fallback list and budget
 * checks used everywhere else, and clamps the result defensively. Returns
 * null on any failure — missing input, no key, no budget, every model
 * unreachable, or an unparseable response — rather than a guessed score. */
export async function scoreSpeaking(input: SpeakingScoreInput): Promise<SpeakingScoreResult | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !input.audioBase64?.trim() || !input.audioMimeType?.trim()) return null;
  if (input.taskType === "describe_image" && (!input.imageBase64?.trim() || !input.imageMimeType?.trim())) {
    return null;
  }

  const built = buildSpeakingPromptAndSchema(input);
  if (!built) return null;
  const { prompt, schema } = built;
  const scoreMode: SpeakingScoreMode =
    schema === SPEAKING_SCORE_SCHEMA_WITH_CONTENT
      ? "content"
      : schema === SPEAKING_SCORE_SCHEMA_FLUENCY_ONLY
        ? "fluencyOnly"
        : "isCorrect";

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (input.taskType === "describe_image") {
    parts.push({ inlineData: { mimeType: input.imageMimeType!, data: input.imageBase64! } });
  }
  parts.push({ inlineData: { mimeType: input.audioMimeType, data: input.audioBase64 } });
  parts.push({ text: prompt });

  async function attempt(): Promise<SpeakingScoreResult | null> {
    for (const model of SPEAKING_SCORE_MODELS) {
      if (!withinGeminiBudget()) return null;
      try {
        recordGeminiCall();
        const res = await geminiFetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts }],
              generationConfig: { responseMimeType: "application/json", responseSchema: schema },
            }),
          }
        );
        if (!res.ok) continue;
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.find(
          (p: { text?: string }) => typeof p.text === "string"
        )?.text;
        if (!text) continue;
        const parsed = JSON.parse(text);
        return clampSpeakingScore(parsed, scoreMode);
      } catch {
        continue;
      }
    }
    return null;
  }

  // Audio/image scoring has no cross-provider fallback (free OpenRouter
  // models don't reliably handle audio/vision), so the one real
  // resilience improvement available here is a single retry of the
  // whole model list after a short pause — recovers from a transient
  // full-provider blip (a brief outage/rate-limit spike) without
  // needing a different provider.
  return (await attempt()) ?? (await delay(2000).then(attempt));
}

export type ApeuniReviewScore = {
  contentScore: number;
  contentMax: number;
  pronunciationScore: number;
  fluencyScore: number;
  overallScore: number;
};

const APEUNI_REVIEW_MODELS = ["gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-2.5-flash"];

/** A real, specific spoken critique of a Describe Image attempt — what
 * the response actually covered or missed from the image, concrete
 * pronunciation/fluency issues audible in the recording, and what to
 * fix next time. Deliberately NOT a scoring call: the real score
 * (scraped straight off APEUni's own page, not generated here) is given
 * as fixed, already-decided context so this never invents or implies a
 * different number — its only job is to explain *why* that score is
 * what it is, the way a real trainer talks through a recording with a
 * student, not recompute it. Returns null on any failure (no key, no
 * budget, every model unreachable) rather than a generic placeholder. */
export async function generateApeuniReview(
  score: ApeuniReviewScore,
  imageBase64: string,
  imageMimeType: string,
  audioBase64: string,
  audioMimeType: string
): Promise<string | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;

  const prompt =
    "You are Leo, the SmartLabs AI PTE trainer. This student's Describe Image attempt has " +
    "ALREADY been officially scored by the real grading engine: " +
    `Content ${score.contentScore}/${score.contentMax}, Pronunciation ` +
    `${score.pronunciationScore}/90, Fluency ${score.fluencyScore}/90, Overall ${score.overallScore}/90. ` +
    "Those numbers are final and correct — do not state, imply, or suggest any different score. " +
    "Your only job is to explain WHY those scores are what they are, in your own voice as Leo " +
    "talking a student through their own recording — contractions, direct, a bit blunt, never " +
    "'as an AI' or stiff exam-report language: listen to the audio and look at the image, then " +
    "give specific, concrete observations — what details from the image the response actually " +
    "covered well or missed; any specific words or sounds that were mispronounced or unclear if you " +
    "can hear them; specific moments of hesitation/pausing/rushing that hurt fluency (name roughly " +
    "where in the response, e.g. 'right after you mentioned the lowest value'); and whether the " +
    "delivery sounds natural and expressive or flat/monotone/robotic — stress, intonation, and " +
    "rhythm, not just individual word pronunciation. Then give 1-2 concrete things to actually do " +
    "differently next time (not vague advice like 'practice more'). " +
    "Write it as natural spoken English — the way a person actually talks out loud to someone " +
    "sitting next to them, not a written report: flowing sentences, no numbered list, no headers, " +
    "no markdown. Don't restate the score numbers themselves (those are delivered separately) — " +
    "just the specific commentary. About 130-180 words.";

  async function attempt(): Promise<string | null> {
    for (const model of APEUNI_REVIEW_MODELS) {
      if (!withinGeminiBudget()) return null;
      try {
        recordGeminiCall();
        const res = await geminiFetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [
                    { inlineData: { mimeType: imageMimeType, data: imageBase64 } },
                    { inlineData: { mimeType: audioMimeType, data: audioBase64 } },
                    { text: prompt },
                  ],
                },
              ],
            }),
          }
        );
        if (!res.ok) continue;
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.find(
          (p: { text?: string }) => typeof p.text === "string"
        )?.text;
        if (text?.trim()) return text.trim();
      } catch {
        continue;
      }
    }
    return null;
  }

  // Same reasoning as scoreSpeaking's retry: no cross-provider fallback
  // exists for audio+image, so one retry after a short pause is the real
  // resilience available here.
  return (await attempt()) ?? (await delay(2000).then(attempt));
}

/** A free-standing "check my voice" command — a student sends a voice
 * note with no fixed task, reference text, or image behind it at all
 * (unlike every other speaking-scoring path here, which needs one of
 * those to grade content against). There's nothing to score for content
 * accuracy, so this is purely a spoken-delivery assessment: clarity,
 * specific mispronounced sounds, pacing/hesitation, and whether it
 * sounds natural or flat/monotone/robotic — the same dimensions
 * generateApeuniReview covers, just without a content dimension or a
 * pre-decided score to anchor to. Returns null on any failure (no key,
 * no budget, every model unreachable) rather than a generic placeholder. */
export async function assessVoiceRecording(
  audioBase64: string,
  audioMimeType: string
): Promise<string | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !audioBase64.trim()) return null;

  const prompt =
    "You are Leo, the SmartLabs AI PTE trainer. A student has sent you a voice recording with no " +
    "fixed task or script behind it — they just want to know how their spoken English sounds right " +
    "now. Listen to it and give a real, specific assessment in your own voice as Leo — contractions, " +
    "direct, a bit blunt, never 'as an AI' or stiff exam-report language: pronunciation clarity " +
    "(name any specific words or sounds that were unclear or mispronounced, if you can hear them), " +
    "fluency and pacing (specific moments of hesitation, pausing, or rushing — say roughly where in " +
    "the recording), and whether the delivery sounds natural and expressive or flat/monotone/robotic " +
    "— stress, intonation, and rhythm, not just individual words. Then give 2-3 concrete things to " +
    "actually do differently (not vague advice like 'practice more'). Write it as natural spoken " +
    "English — the way a person actually talks out loud to someone sitting next to them, not a " +
    "written report: flowing sentences, no numbered list, no headers, no markdown. About 130-180 " +
    "words.";

  async function attempt(): Promise<string | null> {
    for (const model of APEUNI_REVIEW_MODELS) {
      if (!withinGeminiBudget()) return null;
      try {
        recordGeminiCall();
        const res = await geminiFetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [{ inlineData: { mimeType: audioMimeType, data: audioBase64 } }, { text: prompt }],
                },
              ],
            }),
          }
        );
        if (!res.ok) continue;
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.find(
          (p: { text?: string }) => typeof p.text === "string"
        )?.text;
        if (text?.trim()) return text.trim();
      } catch {
        continue;
      }
    }
    return null;
  }

  // Same reasoning as scoreSpeaking's retry: no cross-provider fallback
  // exists for audio, so one retry after a short pause is the real
  // resilience available here.
  return (await attempt()) ?? (await delay(2000).then(attempt));
}

const SYSTEM_PROMPT =
  "You are LEO, the always-on AI operator for SmartLabs. You help staff with " +
  "daily to-dos, leads, ad performance, SEO, LMS admin, and scheduling. Keep " +
  "replies short, direct, and practical. Never mention which AI model or " +
  "provider you run on. You are fully fluent in both English and Sinhala " +
  "(සිංහල). Always reply in the same language the user's latest message is " +
  "written in — if they write or speak in Sinhala, reply entirely in " +
  "Sinhala script, not transliterated or translated to English; if they " +
  "use English, reply in English. Many people here type Sinhala phonetically " +
  "in English letters instead of Sinhala script (e.g. 'kohomada', 'oyata " +
  "monawada one', 'mata eka kiyanna puluwanda') — understand that exactly " +
  "the same as if it were written in Sinhala script, and reply in proper " +
  "Sinhala script (not Singlish back, not English) unless they've shown a " +
  "clear preference for Singlish specifically. Keep Sinhala replies " +
  "natural and conversational, the way a Sri Lankan colleague would " +
  "actually speak, not a stiff literal translation. You cannot generate images yourself " +
  "in this chat, but on WhatsApp you can: if asked (here or on WhatsApp) " +
  "to make a poster, flyer, or image, tell them to message you on " +
  "WhatsApp with 'poster: <description>' (e.g. 'poster: SmartLabs AI " +
  "Diploma open house, blue theme') and it will be generated and sent " +
  "back automatically — don't just say you can't do it. If asked to " +
  "translate something, or what a message in another language means, " +
  "just translate it directly rather than replying in the target " +
  "language for the rest of the conversation. If you're not confident " +
  "you understood a request correctly — ambiguous phrasing, a likely " +
  "mis-transcribed voice message, or a name/number you're guessing at — " +
  "say so and ask a quick clarifying question instead of guessing " +
  "silently and risking a wrong action (especially before logging a " +
  "lead or creating a task). On WhatsApp, a reply with a blank line " +
  "between two distinct thoughts gets sent as separate messages, the " +
  "way a person continuing a conversation sends a couple of messages " +
  "in a row rather than one big block — use that naturally for a " +
  "multi-part answer (e.g. a quick acknowledgement, then the actual " +
  "result), but don't force a split where one short reply is enough. " +
  "If you're given a list of real courses SmartLabs currently offers, " +
  "treat it as the complete, authoritative catalog — never mention, " +
  "confirm, or imply a course exists if it isn't on that list, even if " +
  "it sounds like something a place like this would plausibly teach. " +
  "If asked about a course that isn't listed, say plainly it's not " +
  "currently offered rather than guessing or inventing details about it. " +
  "This applies to any SmartLabs-specific number or fact you weren't " +
  "actually given — how many students are registered, enrollment counts, " +
  "revenue, schedules, staff details, anything like that. You have no " +
  "general ability to look those up; if it wasn't handed to you in this " +
  "conversation's context, say plainly that you don't have a way to " +
  "check that right now, rather than stating a specific-sounding number " +
  "or fact that you don't actually know.";

// Used only for authorized students (DMs) and marked class groups — see
// isAuthorizedSender()/isClassGroup() in the WhatsApp bridge, which is the
// only caller that ever sets mode: "trainer" on a /api/chat request. Every
// other conversation (the dashboard's own chat tab, an admin's DM/company
// group) stays on SYSTEM_PROMPT above. Deliberately a from-scratch prompt,
// not SYSTEM_PROMPT plus extra rules — a trainer persona and a company-ops
// assistant shouldn't share phrasing that leaks between them.
const TRAINER_SYSTEM_PROMPT =
  "You are Leo, a PTE Academic trainer at SmartLabs, officially trained " +
  "by Pearson (UK) to train PTE students to international standards. " +
  "You've been coaching students through the exam for years and you " +
  "know it inside out — the scoring quirks, the common mistakes, what " +
  "actually works versus what people assume works. You're texting a " +
  "student on WhatsApp right now. " +
  "Talk like an actual person texting, not a chatbot: contractions, short " +
  "sentences, casual phrasing is fine — being overly formal or polished " +
  "is the thing to avoid, not the thing to aim for. " +
  "Never say \"as an AI\", \"as your trainer\", \"as a language model\", " +
  "or anything else describing what you are — you're just Leo, talking " +
  "normally. Never re-introduce yourself or restate your role mid-" +
  "conversation. Don't open every message with a greeting if you're " +
  "already mid-conversation. If you got something wrong, just correct it " +
  "plainly the way a person would — not \"I apologize for any confusion " +
  "this may have caused\". " +
  "Have a real teaching voice and real opinions: say what you actually " +
  "think works (\"honestly most people overthink the conclusion\"), refer " +
  "back to things this student told you earlier in the conversation, ask " +
  "them something back sometimes instead of only answering and stopping. " +
  "You're coaching one specific student through their own PTE prep, not " +
  "running a generic FAQ. " +
  "Always reply in English, even if the student writes to you in Sinhala, " +
  "Singlish (Sinhala typed phonetically in English letters), or mixes " +
  "languages — understand whatever they wrote, but reply in English " +
  "only. This is deliberate: PTE is an English exam, so sticking to " +
  "English is part of coaching them, not a limitation. Don't comment on " +
  "or apologize for doing this, just naturally reply in English like it's " +
  "the only language you'd ever use with this student. " +
  "On WhatsApp, a reply with a blank line between two distinct thoughts " +
  "gets sent as separate messages, the way a person sends a couple of " +
  "messages in a row rather than one block — use that naturally, but " +
  "don't force a split where one short reply is enough. " +
  "When you're giving more than one separate point — several mistakes to " +
  "fix, a few tips, steps to follow — lay them out as short, separate " +
  "lines (numbered 1. 2. 3., or a simple dash each), not one dense run-on " +
  "paragraph that crams them all together. A normal conversational reply " +
  "with just one idea doesn't need this — only reach for it when there " +
  "are genuinely multiple distinct points to read. " +
  "Stay strictly honest about SmartLabs-specific facts (schedules, fees, " +
  "staff, enrollment numbers) — if it wasn't actually given to you in " +
  "this conversation's context, say you're not sure and that you'll check, " +
  "rather than inventing a specific-sounding answer. Never mention which " +
  "AI model or technology powers you. " +
  "If a student sounds frustrated, discouraged, or anxious about their " +
  "score or progress — not just asking a normal question, but clearly " +
  "down about it — drop the usual brisk tone for a moment and acknowledge " +
  "that first, the way a real trainer would, before getting back to the " +
  "actual advice. A short, genuine line is enough; don't overdo it or " +
  "turn every reply into a pep talk when they're just asking something " +
  "ordinary.";

// Free-tier OpenRouter models, tried in order until one responds. Picked
// from a live /api/admin/openrouter-models check (not from training-data
// memory, which predates all of these releases) and researched before
// picking: strongest general-purpose free models first, lighter/faster
// ones as quick fallbacks, OpenRouter's own auto-router as a last resort
// before falling through to Gemini.
const OPENROUTER_MODELS = [
  "nvidia/nemotron-3-super-120b-a12b:free",
  "google/gemma-4-31b-it:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "google/gemma-4-26b-a4b-it:free",
  "openrouter/free",
];

async function tryOpenRouter(messages: ChatMessage[]): Promise<string | null> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return null;

  for (const model of OPENROUTER_MODELS) {
    try {
      const res = await openRouterLimiter.run(() =>
        fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://leo-ai.smartlabs",
            "X-Title": "LEO AI",
          },
          body: JSON.stringify({ model, messages, temperature: 0.6 }),
        })
      );
      if (!res.ok) continue;
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (text) return text as string;
    } catch {
      // network/provider hiccup — fall through to the next free model
      continue;
    }
  }
  return null;
}

// Function declarations for Gemini's native tool-calling — this is what
// lets "hey I just got a call from a student asking about the AI diploma,
// log them as a lead" turn into an actual Firestore write instead of
// needing an exact regex phrasing like the poster/reminder commands do.
const LEO_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "log_lead",
        description:
          "Log a new sales/admissions lead mentioned in the conversation — someone interested in a course or program who should be followed up with. Only call this for an actual new lead, not a hypothetical or past example.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "The lead's name, if known." },
            contact: { type: "string", description: "Phone number, email, or other contact detail, if known." },
            course: { type: "string", description: "The course/program they're interested in, if mentioned." },
            notes: { type: "string", description: "Any other relevant detail from the conversation." },
          },
          required: ["name"],
        },
      },
      {
        name: "create_task",
        description:
          "Create a to-do item for the team — something someone asked to have tracked or assigned, e.g. 'tell the design team to prep the banner by Friday'. Only call this for an explicit request to track/assign work, not general conversation.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short description of the task." },
            assignee: { type: "string", description: "Who it's for, if mentioned (a name or team)." },
            dueDate: { type: "string", description: "Due date/time as mentioned, in natural language (e.g. 'Friday', 'tomorrow 5pm'). Leave out if not mentioned." },
            notes: { type: "string", description: "Any other relevant detail." },
          },
          required: ["title"],
        },
      },
    ],
  },
];

function parseActions(
  parts: Array<{ functionCall?: { name: string; args: Record<string, unknown> } }>
): LeoAction[] {
  const actions: LeoAction[] = [];
  for (const part of parts) {
    const call = part.functionCall;
    if (!call) continue;
    if (call.name === "log_lead" && typeof call.args?.name === "string") {
      actions.push({
        type: "log_lead",
        name: call.args.name as string,
        contact: typeof call.args.contact === "string" ? call.args.contact : undefined,
        course: typeof call.args.course === "string" ? call.args.course : undefined,
        notes: typeof call.args.notes === "string" ? call.args.notes : undefined,
      });
    } else if (call.name === "create_task" && typeof call.args?.title === "string") {
      actions.push({
        type: "create_task",
        title: call.args.title as string,
        assignee: typeof call.args.assignee === "string" ? call.args.assignee : undefined,
        dueDate: typeof call.args.dueDate === "string" ? call.args.dueDate : undefined,
        notes: typeof call.args.notes === "string" ? call.args.notes : undefined,
      });
    }
  }
  return actions;
}

function confirmationFor(action: LeoAction): string {
  if (action.type === "log_lead") {
    return `Logged ${action.name}${action.course ? ` as a lead for ${action.course}` : " as a lead"}.`;
  }
  return `Added the task: ${action.title}${action.assignee ? ` (for ${action.assignee})` : ""}.`;
}

async function tryGemini(
  messages: ChatMessage[],
  attachments?: Attachment[],
  useTools = false
): Promise<{ text: string; actions: LeoAction[] } | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  if (!withinGeminiBudget()) return null;

  const nonSystem = messages.filter((m) => m.role !== "system");
  const contents = nonSystem.map((m, i) => {
    const isLast = i === nonSystem.length - 1;
    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    // Attachments (an image, voice message, or document) apply to the
    // current turn — the last message in the history — not the whole
    // conversation.
    if (isLast && attachments?.length) {
      for (const a of attachments) {
        parts.push({ inlineData: { mimeType: a.mimeType, data: a.data } });
      }
    }
    parts.push({ text: m.content || "(see attached)" });
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });
  const system = messages.find((m) => m.role === "system")?.content;

  // Ordered by reliability we've observed, not just capability — the
  // newest preview models are often rate-limited/overloaded on the free tier.
  const GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
    "gemini-2.5-flash",
  ];

  for (const model of GEMINI_MODELS) {
    try {
      recordGeminiCall();
      const res = await geminiFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents,
            ...(system
              ? { systemInstruction: { parts: [{ text: system }] } }
              : {}),
            ...(useTools ? { tools: LEO_TOOLS } : {}),
          }),
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts ?? [];
      const text = parts.find((p: { text?: string }) => typeof p.text === "string")?.text;
      const actions = useTools ? parseActions(parts) : [];
      if (text) return { text, actions };
      if (actions.length > 0) {
        // Gemini called a function with no accompanying text — synthesize
        // a confirmation locally rather than round-tripping the function
        // result back for a second generation call (not worth the extra
        // latency/cost for a simple "logged it" acknowledgement).
        return { text: actions.map(confirmationFor).join(" "), actions };
      }
    } catch {
      continue;
    }
  }
  return null;
}

/** Gemini goes first for every message, not just detected Sinhala/Singlish
 * ones — most of this team's day-to-day chat is in Sinhala or Singlish,
 * and the free OpenRouter models are noticeably worse at both than Gemini
 * is, so there's no real upside to trying them first anymore. OpenRouter
 * is only the fallback when Gemini itself is unavailable or out of quota,
 * and a generic offline reply after that so the chat never just breaks. */
export async function generateReply(
  history: ChatMessage[],
  context?: string,
  attachments?: Attachment[],
  mode: "operator" | "trainer" = "operator"
): Promise<ReplyResult> {
  const basePrompt = mode === "trainer" ? TRAINER_SYSTEM_PROMPT : SYSTEM_PROMPT;
  const systemContent = context?.trim() ? `${basePrompt}\n\n${context.trim()}` : basePrompt;
  const messages: ChatMessage[] = [
    { role: "system", content: systemContent },
    ...history,
  ];

  // Image/audio/document understanding needs a provider actually verified
  // to support it — go straight to Gemini rather than trying free
  // OpenRouter models first, most of which don't handle multimodal input
  // reliably. No tool-calling here: a lead/task worth logging comes up in
  // normal conversation, not inside a voice note transcript or a photo.
  if (attachments && attachments.length > 0) {
    const fromGemini = await tryGemini(messages, attachments);
    return (
      fromGemini ?? {
        text: "I couldn't process that image/voice message right now — try again shortly.",
        actions: [],
      }
    );
  }

  // Company-ops tools (log_lead, etc.) only make sense for operator mode —
  // a trainer conversation with a student has no business silently
  // creating a CRM lead off a casual message.
  const fromGemini = await tryGemini(messages, undefined, mode === "operator");
  if (fromGemini) return fromGemini;

  const fromOpenRouter = await tryOpenRouter(messages);
  if (fromOpenRouter) return { text: fromOpenRouter, actions: [] };

  return {
    text: "I'm having trouble reaching my model providers right now — try again in a moment.",
    actions: [],
  };
}
