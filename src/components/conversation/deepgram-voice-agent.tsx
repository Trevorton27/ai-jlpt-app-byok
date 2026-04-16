"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import {
  Mic, Phone, PhoneOff, Volume2, VolumeX,
  Languages, Play, Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { LoadingDots } from "@/components/ui/loading";
import { jlptLevelLabel } from "@/lib/utils";

// ── Types ────────────────────────────────────────────────────────────────────

interface VoiceAgentProps {
  level: number;
  topic: string;
  topicJp: string;
  sessionId: string | null;
  onEnd: (messageCount: number) => void;
}

interface TranscriptEntry {
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
}

type AgentState = "idle" | "connecting" | "connected" | "disconnecting" | "error";

// Deepgram Voice Agent event types we handle
interface DeepgramEvent {
  type: string;
  role?: string;
  content?: string;
  description?: string;
}

// ── Component ────────────────────────────────────────────────────────────────

export function VoiceAgent({
  level, topic, topicJp, sessionId, onEnd,
}: VoiceAgentProps) {
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [showTranslation, setShowTranslation] = useState(false);
  const [translations, setTranslations] = useState<Record<number, string>>({});
  const [translating, setTranslating] = useState(false);
  const [playingTranslation, setPlayingTranslation] = useState<number | null>(null);
  const [agentState, setAgentState] = useState<AgentState>("idle");
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [conversationEnded, setConversationEnded] = useState(false);

  // ── Refs (avoid stale closures across async boundaries) ───────────────────
  const transcriptRef = useRef<TranscriptEntry[]>([]);
  const agentStateRef = useRef<AgentState>("idle");
  const mountedRef = useRef(true);
  const mutedRef = useRef(false);
  const volumeRef = useRef(0.8);

  // Audio infrastructure
  const wsRef = useRef<WebSocket | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Playback queue for incoming TTS PCM frames
  const audioQueueRef = useRef<ArrayBuffer[]>([]);
  const isPlayingAudioRef = useRef(false);

  // ── Keep refs in sync ─────────────────────────────────────────────────────
  useEffect(() => { transcriptRef.current = transcript; }, [transcript]);
  useEffect(() => { agentStateRef.current = agentState; }, [agentState]);
  useEffect(() => { mutedRef.current = muted; }, [muted]);
  useEffect(() => { volumeRef.current = volume; }, [volume]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Safe setState — no-ops after unmount to prevent React warnings
  function safeSet<T>(setter: React.Dispatch<React.SetStateAction<T>>) {
    return (value: React.SetStateAction<T>) => {
      if (mountedRef.current) setter(value);
    };
  }
  const safeSetTranscript = safeSet(setTranscript);
  const safeSetError = safeSet(setError);
  const safeSetAgentState = safeSet(setAgentState);
  const safeSetIsSpeaking = safeSet(setIsSpeaking);

  // ── Translation fetching ──────────────────────────────────────────────────
  useEffect(() => {
    if (!showTranslation) return;

    const untranslated = transcript
      .map((entry, i) => ({ entry, i }))
      .filter(({ entry, i }) => entry.role === "assistant" && !(i in translations));

    if (untranslated.length === 0) return;

    let cancelled = false;
    setTranslating(true);

    Promise.all(
      untranslated.map(async ({ entry, i }) => {
        try {
          const res = await fetch("/api/translate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: entry.content }),
          });
          if (res.ok) {
            const { translation } = await res.json();
            if (!cancelled) setTranslations((prev) => ({ ...prev, [i]: translation }));
          }
        } catch { /* silently skip */ }
      })
    ).finally(() => { if (!cancelled) setTranslating(false); });

    return () => { cancelled = true; };
  }, [showTranslation, transcript, translations]);

  // ── TTS playback of English translations ─────────────────────────────────
  async function playEnglishTranslation(text: string, index: number) {
    if (playingTranslation !== null) return;
    setPlayingTranslation(index);
    try {
      const res = await fetch("/api/deepgram/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.onended = () => { setPlayingTranslation(null); URL.revokeObjectURL(url); };
        audio.onerror = () => setPlayingTranslation(null);
        await audio.play();
      } else {
        setPlayingTranslation(null);
      }
    } catch {
      setPlayingTranslation(null);
    }
  }

  // ── Incoming TTS audio queue ──────────────────────────────────────────────
  function playNextAudio() {
    const ac = audioContextRef.current;
    if (!ac || audioQueueRef.current.length === 0) {
      isPlayingAudioRef.current = false;
      safeSetIsSpeaking(false);
      return;
    }

    isPlayingAudioRef.current = true;
    const buffer = audioQueueRef.current.shift()!;

    // Convert incoming Int16 PCM (16 kHz, mono) → Web Audio Float32
    const int16 = new Int16Array(buffer);
    const audioBuffer = ac.createBuffer(1, int16.length, 16000);
    const channelData = audioBuffer.getChannelData(0);
    for (let i = 0; i < int16.length; i++) {
      channelData[i] = int16[i] / 32768;
    }

    const sourceNode = ac.createBufferSource();
    sourceNode.buffer = audioBuffer;

    const gain = gainNodeRef.current ?? ac.createGain();
    sourceNode.connect(gain);
    gain.connect(ac.destination);

    sourceNode.onended = playNextAudio;
    sourceNode.start();
  }

  function enqueueAudio(buffer: ArrayBuffer) {
    audioQueueRef.current.push(buffer);
    if (!isPlayingAudioRef.current) {
      safeSetIsSpeaking(true);
      playNextAudio();
    }
  }

  // ── Deepgram event handler ────────────────────────────────────────────────
  function handleDeepgramEvent(event: DeepgramEvent) {
    switch (event.type) {
      case "SettingsApplied":
        // Agent is configured and ready — transition to live state
        safeSetAgentState("connected");
        agentStateRef.current = "connected";
        break;

      case "ConversationText": {
        const content = event.content?.trim();
        if (!content) break;

        const entry: TranscriptEntry = {
          role: event.role === "user" ? "user" : "assistant",
          content,
          timestamp: new Date(),
        };
        safeSetTranscript((prev) => [...prev, entry]);

        // Persist to backend (fire-and-forget)
        if (sessionId) {
          fetch("/api/conversation/message", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId,
              role: event.role === "user" ? "USER" : "ASSISTANT",
              content,
            }),
          }).catch(() => {});
        }
        break;
      }

      case "AgentStartedSpeaking":
        safeSetIsSpeaking(true);
        break;

      case "AgentAudioDone":
        // The audio queue may still have buffered frames — drain naturally
        break;

      case "Error":
        console.error("[VoiceAgent] Deepgram error event:", event);
        safeSetError(event.description ?? "Voice agent error. Please try again.");
        safeSetAgentState("error");
        agentStateRef.current = "error";
        break;

      // "Welcome" and "UserStartedSpeaking" are received but need no state change
    }
  }

  // ── Audio + WebSocket teardown ────────────────────────────────────────────
  function cleanup() {
    // Stop mic tracks
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;

    // Disconnect audio processing graph
    processorRef.current?.disconnect();
    sourceRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current = null;

    // Closing AudioContext also stops any in-flight BufferSourceNodes
    audioContextRef.current?.close().catch(() => {});
    audioContextRef.current = null;
    gainNodeRef.current = null;

    // Flush pending audio
    audioQueueRef.current = [];
    isPlayingAudioRef.current = false;
  }

  // ── Start session ─────────────────────────────────────────────────────────
  const startAgent = useCallback(async (options?: { keepTranscript?: boolean }) => {
    if (
      agentStateRef.current === "connecting" ||
      agentStateRef.current === "connected"
    ) return;

    safeSetError(null);
    if (!options?.keepTranscript) safeSetTranscript([]);
    safeSetAgentState("connecting");
    agentStateRef.current = "connecting";

    try {
      // Fetch a short-lived Deepgram token + pre-built settings from our server
      const tokenRes = await fetch(
        `/api/deepgram/agent-token?level=${level}&topic=${encodeURIComponent(topic)}`
      );
      if (!tokenRes.ok) throw new Error("Failed to get voice agent token");
      const { token, settings } = await tokenRes.json();

      if (!mountedRef.current || agentStateRef.current !== "connecting") return;

      // Set up AudioContext at 16 kHz to match Deepgram input/output config
      const audioContext = new AudioContext({ sampleRate: 16000 });
      audioContextRef.current = audioContext;

      const gainNode = audioContext.createGain();
      gainNode.gain.value = volumeRef.current;
      gainNodeRef.current = gainNode;

      // Request microphone access
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      streamRef.current = stream;

      if (!mountedRef.current || agentStateRef.current !== "connecting") {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      // Mic → ScriptProcessor → send Int16 PCM to WebSocket
      // Note: ScriptProcessorNode is deprecated in favour of AudioWorkletNode,
      // but has broader browser support. Migrate to AudioWorklet for production.
      const micSource = audioContext.createMediaStreamSource(stream);
      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      sourceRef.current = micSource;
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        if (mutedRef.current) return;
        const float32 = e.inputBuffer.getChannelData(0);
        const int16 = new Int16Array(float32.length);
        for (let i = 0; i < float32.length; i++) {
          const s = Math.max(-1, Math.min(1, float32[i]));
          int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(int16.buffer);
        }
      };

      micSource.connect(processor);
      // Connect to destination to avoid Chrome silently discarding the node
      processor.connect(audioContext.destination);

      // Open Deepgram Voice Agent WebSocket with temp token as query param
      // (browser WebSocket API doesn't support custom headers)
      const ws = new WebSocket(`wss://agent.deepgram.com/agent?token=${token}`);
      wsRef.current = ws;

      ws.onopen = () => {
        // First frame MUST be the SettingsConfiguration JSON
        ws.send(JSON.stringify(settings));
      };

      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          try {
            handleDeepgramEvent(JSON.parse(event.data) as DeepgramEvent);
          } catch {
            console.warn("[VoiceAgent] Unparseable event:", event.data);
          }
        } else if (event.data instanceof ArrayBuffer) {
          enqueueAudio(event.data);
        } else if (event.data instanceof Blob) {
          // Some browsers wrap binary frames in Blob
          event.data.arrayBuffer().then(enqueueAudio);
        }
      };

      ws.onerror = () => {
        safeSetError("Connection error. Please try again.");
        safeSetAgentState("error");
        agentStateRef.current = "error";
        cleanup();
      };

      ws.onclose = () => {
        if (agentStateRef.current !== "disconnecting") {
          safeSetAgentState("idle");
          agentStateRef.current = "idle";
        }
      };
    } catch (err) {
      if (!mountedRef.current) return;

      safeSetAgentState("error");
      agentStateRef.current = "error";
      cleanup();

      if (err instanceof DOMException && err.name === "NotAllowedError") {
        safeSetError(
          "Microphone access is required. Please allow microphone access and try again."
        );
      } else {
        console.error("[VoiceAgent] startAgent error:", err);
        safeSetError(
          "Failed to connect to voice agent. Please check your connection and try again."
        );
      }
    }
  }, [level, topic]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Stop session ──────────────────────────────────────────────────────────
  const stopAgent = useCallback(async () => {
    if (
      agentStateRef.current === "idle" ||
      agentStateRef.current === "disconnecting"
    ) return;

    safeSetAgentState("disconnecting");
    agentStateRef.current = "disconnecting";

    wsRef.current?.close();
    wsRef.current = null;

    cleanup();

    if (mountedRef.current) {
      setAgentState("idle");
      agentStateRef.current = "idle";
      setIsSpeaking(false);
      setConversationEnded(true);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const finishReview = useCallback(() => {
    onEnd(transcriptRef.current.length);
  }, [onEnd]);

  const resumeConversation = useCallback(() => {
    setConversationEnded(false);
    safeSetError(null);
    startAgent({ keepTranscript: true });
  }, [startAgent]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Volume / mute ─────────────────────────────────────────────────────────
  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      mutedRef.current = next;
      return next;
    });
  }, []);

  const adjustVolume = useCallback((val: number) => {
    setVolume(val);
    volumeRef.current = val;
    setMuted(false);
    mutedRef.current = false;
    if (gainNodeRef.current) gainNodeRef.current.gain.value = val;
  }, []);

  // ── Derived UI state ──────────────────────────────────────────────────────
  const isConnected = agentState === "connected";
  const isStarting = agentState === "connecting";

  // ── Post-conversation transcript review ───────────────────────────────────
  if (conversationEnded && transcript.length > 0) {
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-3 w-3 rounded-full bg-gray-400" />
            <span className="text-sm font-medium">Conversation ended</span>
            <Badge>{jlptLevelLabel(level)}</Badge>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted">{topic}</span>
            <span className="text-sm text-muted jp-text">{topicJp}</span>
          </div>
        </div>

        <Card className="py-8 text-center">
          <PhoneOff className="h-8 w-8 text-muted mx-auto mb-3" />
          <h3 className="text-lg font-semibold mb-1">Conversation Ended</h3>
          <p className="text-sm text-muted mb-4">
            {transcript.length} messages exchanged. Review your transcript below.
          </p>
          <div className="flex items-center justify-center gap-3">
            <Button variant="secondary" onClick={finishReview}>
              Back to Topics
            </Button>
            <Button onClick={resumeConversation}>
              <Phone className="h-4 w-4" /> Resume Conversation
            </Button>
          </div>
        </Card>

        <TranscriptView
          transcript={transcript}
          showTranslation={showTranslation}
          setShowTranslation={setShowTranslation}
          translations={translations}
          translating={translating}
          playingTranslation={playingTranslation}
          onPlayTranslation={playEnglishTranslation}
          isLive={false}
          isSpeaking={false}
        />
      </div>
    );
  }

  // ── Main session view ─────────────────────────────────────────────────────
  return (
    <div className="space-y-6">
      {/* Status bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div
            className={`h-3 w-3 rounded-full ${
              isConnected
                ? isSpeaking
                  ? "bg-emerald-500 animate-pulse"
                  : "bg-emerald-500"
                : isStarting
                  ? "bg-amber-500 animate-pulse"
                  : "bg-gray-400"
            }`}
          />
          <span className="text-sm font-medium">
            {isConnected
              ? isSpeaking
                ? "Agent is speaking..."
                : "Listening..."
              : isStarting
                ? "Connecting..."
                : "Disconnected"}
          </span>
          <Badge>{jlptLevelLabel(level)}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted">{topic}</span>
          <span className="text-sm text-muted jp-text">{topicJp}</span>
        </div>
      </div>

      {/* Voice interface card */}
      <Card className="py-12 text-center">
        {error ? (
          <div className="space-y-4">
            <p className="text-red-500 text-sm">{error}</p>
            <Button onClick={() => startAgent()} disabled={isStarting}>
              Try Again
            </Button>
          </div>
        ) : !isConnected && !isStarting ? (
          <div className="space-y-6">
            <div className="mx-auto w-24 h-24 rounded-full bg-primary/10 flex items-center justify-center">
              <Phone className="h-10 w-10 text-primary" />
            </div>
            <div>
              <h3 className="text-lg font-semibold mb-1">Voice Conversation</h3>
              <p className="text-sm text-muted max-w-md mx-auto">
                Start a real-time voice conversation with Fumi about{" "}
                <span className="font-medium">{topic}</span> at{" "}
                {jlptLevelLabel(level)} level. Speak naturally in Japanese.
              </p>
            </div>
            <Button size="lg" onClick={() => startAgent()}>
              <Phone className="h-5 w-5" /> Start Voice Session
            </Button>
          </div>
        ) : isStarting ? (
          <div className="space-y-6">
            <div className="mx-auto w-24 h-24 rounded-full bg-primary/10 flex items-center justify-center">
              <Loader2 className="h-10 w-10 text-primary animate-spin" />
            </div>
            <p className="text-sm text-muted">Connecting to agent...</p>
          </div>
        ) : (
          <div className="space-y-8">
            {/* Speaking indicator */}
            <div className="relative mx-auto w-32 h-32">
              <div
                className={`absolute inset-0 rounded-full transition-all duration-300 ${
                  isSpeaking ? "bg-primary/20 scale-110" : "bg-primary/10 scale-100"
                }`}
              />
              <div
                className={`absolute inset-3 rounded-full transition-all duration-300 ${
                  isSpeaking ? "bg-primary/30 scale-105" : "bg-primary/15 scale-100"
                }`}
              />
              <div className="absolute inset-6 rounded-full bg-primary/20 flex items-center justify-center">
                {isSpeaking ? (
                  <Volume2 className="h-10 w-10 text-primary animate-pulse-soft" />
                ) : (
                  <Mic className="h-10 w-10 text-primary" />
                )}
              </div>
            </div>

            <p className="text-sm text-muted">
              {isSpeaking
                ? "The agent is speaking. Listen carefully..."
                : "Your turn! Speak in Japanese."}
            </p>

            {/* Controls */}
            <div className="flex items-center justify-center gap-4">
              <Button variant="ghost" size="sm" onClick={toggleMute}>
                {muted ? (
                  <VolumeX className="h-5 w-5" />
                ) : (
                  <Volume2 className="h-5 w-5" />
                )}
              </Button>

              <input
                type="range"
                min={0}
                max={1}
                step={0.1}
                value={muted ? 0 : volume}
                onChange={(e) => adjustVolume(Number(e.target.value))}
                className="w-24 accent-primary"
              />

              <Button variant="danger" size="lg" onClick={stopAgent}>
                <PhoneOff className="h-5 w-5" /> End Conversation
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Live transcript */}
      {transcript.length > 0 && (
        <TranscriptView
          transcript={transcript}
          showTranslation={showTranslation}
          setShowTranslation={setShowTranslation}
          translations={translations}
          translating={translating}
          playingTranslation={playingTranslation}
          onPlayTranslation={playEnglishTranslation}
          isLive={true}
          isSpeaking={isConnected && isSpeaking}
        />
      )}
    </div>
  );
}

// ── Transcript display (shared by live and post-conversation views) ───────────

function TranscriptView({
  transcript,
  showTranslation,
  setShowTranslation,
  translations,
  translating,
  playingTranslation,
  onPlayTranslation,
  isLive,
  isSpeaking,
}: {
  transcript: TranscriptEntry[];
  showTranslation: boolean;
  setShowTranslation: (fn: (prev: boolean) => boolean) => void;
  translations: Record<number, string>;
  translating: boolean;
  playingTranslation: number | null;
  onPlayTranslation: (text: string, index: number) => void;
  isLive: boolean;
  isSpeaking: boolean;
}) {
  return (
    <Card>
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-semibold text-muted uppercase tracking-wide">
          Transcript
        </h3>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setShowTranslation((prev) => !prev)}
          className="text-xs"
        >
          <Languages className="h-3.5 w-3.5" />
          {showTranslation ? "Hide English Translation" : "Show English Translation"}
          {showTranslation && translating && (
            <Loader2 className="h-3 w-3 animate-spin ml-1" />
          )}
        </Button>
      </div>

      <div className={`space-y-3 overflow-y-auto ${isLive ? "max-h-64" : "max-h-[60vh]"}`}>
        {transcript.map((entry, i) => {
          const english = translations[i];
          return (
            <div
              key={i}
              className={`flex ${entry.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <div
                className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm ${
                  entry.role === "user"
                    ? "bg-primary text-white"
                    : "bg-background border border-border"
                }`}
              >
                <p className="jp-text whitespace-pre-wrap">{entry.content}</p>
                {showTranslation && entry.role === "assistant" && (
                  <div className="mt-1.5 border-t border-border pt-1.5 flex items-start gap-2">
                    {english ? (
                      <>
                        <p className="text-xs text-muted italic flex-1">{english}</p>
                        <button
                          onClick={() => onPlayTranslation(english, i)}
                          disabled={playingTranslation !== null}
                          className="shrink-0 rounded-full p-1 text-muted hover:text-primary hover:bg-primary/10 transition-colors disabled:opacity-50"
                          title="Play English translation"
                        >
                          {playingTranslation === i ? (
                            <Volume2 className="h-3.5 w-3.5 animate-pulse" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </>
                    ) : (
                      <p className="text-xs text-muted italic">Translating...</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {isLive && isSpeaking && (
          <div className="flex justify-start">
            <div className="rounded-2xl bg-background border border-border px-4 py-2">
              <LoadingDots />
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
