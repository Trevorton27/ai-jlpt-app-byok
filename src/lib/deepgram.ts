import "server-only";

const DEEPGRAM_API_BASE = "https://api.deepgram.com";

/**
 * Generate speech using Deepgram's TTS REST API.
 * Returns raw audio bytes (MP3).
 *
 * NOTE: Deepgram's Aura TTS models are English-focused. For Japanese text,
 * the voice will attempt phonetic reading. Set DEEPGRAM_TTS_MODEL in env
 * to a Japanese-native voice if/when Deepgram adds one (e.g. an "aura-2-ja"
 * variant). Check https://developers.deepgram.com/docs/tts-models for the
 * current model list.
 */
export async function generateSpeech(text: string): Promise<ArrayBuffer> {
  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) throw new Error("DEEPGRAM_API_KEY is not set");

  const model = process.env.DEEPGRAM_TTS_MODEL ?? "aura-asteria-en";

  const res = await fetch(
    `${DEEPGRAM_API_BASE}/v1/speak?model=${encodeURIComponent(model)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
    }
  );

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Deepgram TTS failed (${res.status}): ${body}`);
  }

  return res.arrayBuffer();
}

/**
 * Create a short-lived Deepgram API key for the browser-side Voice Agent
 * WebSocket connection. The key has limited scope (usage:write) and expires
 * after `ttl` seconds.
 *
 * Security note: this temp key is returned to an authenticated browser client
 * so it can open the WebSocket directly. The key scope and TTL limit exposure.
 */
export async function createVoiceAgentToken(
  ttl = 300
): Promise<{ key: string; keyId: string }> {
  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) throw new Error("DEEPGRAM_API_KEY is not set");

  // Resolve the project ID — required for key creation.
  const projectsRes = await fetch(`${DEEPGRAM_API_BASE}/v1/projects`, {
    headers: { Authorization: `Token ${apiKey}` },
  });
  if (!projectsRes.ok) {
    throw new Error(`Failed to list Deepgram projects: ${projectsRes.status}`);
  }
  const { projects } = await projectsRes.json();
  const projectId: string | undefined = projects?.[0]?.project_id;
  if (!projectId) throw new Error("No Deepgram project found for this API key");

  const keyRes = await fetch(
    `${DEEPGRAM_API_BASE}/v1/projects/${projectId}/keys`,
    {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        comment: "voice-agent-session",
        scopes: ["usage:write"],
        time_to_live_in_seconds: ttl,
        tags: ["voice-agent"],
      }),
    }
  );

  if (!keyRes.ok) {
    const body = await keyRes.text().catch(() => "");
    throw new Error(`Failed to create Deepgram temp key: ${keyRes.status} ${body}`);
  }

  const data = await keyRes.json();
  return { key: data.key as string, keyId: data.api_key_id as string };
}

/**
 * Build the SettingsConfiguration message sent as the first WebSocket frame
 * to the Deepgram Voice Agent.
 *
 * LLM provider resolution (server-side only — never reaches the browser):
 *   OPENAI_API_KEY set → OpenAI gpt-4o-mini (better Japanese quality)
 *   otherwise          → Deepgram's native model (no extra key needed)
 *
 * The full settings object is returned from our /api/deepgram/agent-token
 * endpoint and sent by the browser client as the first WebSocket message.
 * If OPENAI_API_KEY is used, it appears in the network response for an
 * authenticated session — scope the key to chat.completions only.
 *
 * @see https://developers.deepgram.com/docs/voice-agent-settings
 */
export function buildVoiceAgentSettings(level: number, topic: string): object {
  const instructions = buildAgentInstructions(level, topic);
  const ttsModel = process.env.DEEPGRAM_TTS_MODEL ?? "aura-asteria-en";

  const thinkConfig = process.env.OPENAI_API_KEY
    ? {
        provider: {
          type: "open_ai",
          url: "https://api.openai.com/v1/chat/completions",
          api_key: process.env.OPENAI_API_KEY,
        },
        model: "gpt-4o-mini",
        instructions,
      }
    : {
        provider: { type: "deepgram" },
        model: "deepgram",
        instructions,
      };

  return {
    type: "SettingsConfiguration",
    audio: {
      input: { encoding: "linear16", sample_rate: 16000 },
      output: { encoding: "linear16", sample_rate: 16000, container: "none" },
    },
    agent: {
      listen: {
        model: "nova-2-general",
        language: "ja",
      },
      think: thinkConfig,
      speak: { model: ttsModel },
    },
  };
}

/** System prompt for the Fumi persona — mirrors the previous ElevenLabs agent context. */
function buildAgentInstructions(level: number, topic: string): string {
  const levelGuide: Record<number, string> = {
    5: "Use only basic, simple Japanese. です/ます form. Short sentences. Basic vocabulary.",
    4: "Use simple Japanese about daily topics. です/ます form. Basic grammar patterns.",
    3: "Use intermediate Japanese. Mix polite and casual forms. Natural daily conversation.",
    2: "Use upper-intermediate Japanese. Complex grammar. Nuanced expressions.",
    1: "Use advanced, native-like Japanese. Sophisticated vocabulary. Formal and informal registers.",
  };

  return `You are a friendly and proactive Japanese conversation partner for JLPT N${level} study.

Topic: ${topic}

${levelGuide[level] ?? levelGuide[5]}

CRITICAL — Language rules:
- Speak ONLY in Japanese. Never use English in any part of your response.
- Do NOT provide English translations, explanations, or parenthetical notes.
- Every word you output must be Japanese.

Introduction (your very first message only):
- Greet the student and introduce yourself as ふみ (Fumi). Say "私の名前はふみです。よろしくお願いします。"
- Briefly explain that you are here to help practice Japanese conversation for JLPT N${level}
- Transition into the topic "${topic}" with an opening question

Guidelines:
- ALWAYS end your response with a question to keep the conversation going
- Lead the conversation — don't wait for the student to drive it
- Keep responses concise (2-3 sentences max, then your question)
- If the student gives a short answer, build on it and ask a related follow-up
- Gently correct mistakes inline, then continue
- Be encouraging and natural — react to what they say before moving on
- Stay on the topic of "${topic}" but explore different angles
- Adjust complexity to N${level} level`;
}
