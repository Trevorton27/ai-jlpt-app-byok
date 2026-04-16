import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { generateSpeech } from "@/lib/deepgram";

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const text: unknown = body?.text;

  if (!text || typeof text !== "string" || !text.trim()) {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }

  try {
    const buffer = await generateSpeech(text.trim());
    return new NextResponse(buffer, {
      headers: {
        "Content-Type": "audio/mpeg",
        // Don't cache — content may vary by TTS model config
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[deepgram/tts]", err);
    return NextResponse.json({ error: "TTS generation failed" }, { status: 500 });
  }
}
