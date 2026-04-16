import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { createVoiceAgentToken, buildVoiceAgentSettings } from "@/lib/deepgram";

/**
 * Returns a short-lived Deepgram API token plus the full SettingsConfiguration
 * object for the Voice Agent WebSocket session.
 *
 * The client opens wss://agent.deepgram.com/agent?token=<token> and sends
 * the returned `settings` JSON as the first WebSocket frame.
 *
 * GET /api/deepgram/agent-token?level=5&topic=Daily+Life
 */
export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const level = Math.max(1, Math.min(5, parseInt(searchParams.get("level") ?? "5", 10)));
  const topic = searchParams.get("topic") ?? "Daily Life";

  try {
    const { key } = await createVoiceAgentToken(300);
    const settings = buildVoiceAgentSettings(level, topic);
    return NextResponse.json({ token: key, settings });
  } catch (err) {
    console.error("[deepgram/agent-token]", err);
    return NextResponse.json(
      { error: "Failed to create voice agent session" },
      { status: 500 }
    );
  }
}
