import { NextRequest, NextResponse } from "next/server";
import { assessVoiceRecording } from "@/lib/llmRouter";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const audioBase64 = typeof body?.audioBase64 === "string" ? body.audioBase64 : "";
  const audioMimeType = typeof body?.audioMimeType === "string" ? body.audioMimeType : "";
  if (!audioBase64.trim() || !audioMimeType.trim()) {
    return NextResponse.json({ error: "audioBase64 and audioMimeType are required" }, { status: 400 });
  }

  const review = await assessVoiceRecording(audioBase64, audioMimeType);
  if (!review) {
    return NextResponse.json({ error: "Voice assessment failed or is unavailable" }, { status: 502 });
  }

  return NextResponse.json({ review });
}
