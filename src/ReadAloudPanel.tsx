import { useEffect, useMemo, useRef, useState } from "react";
import {
  Play,
  Pause,
  Square,
  SkipBack,
  SkipForward,
  ClipboardPaste,
  Pencil,
  Trash2,
  Loader2,
  BookOpenText,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { readText as readClipboard } from "@tauri-apps/plugin-clipboard-manager";
import { splitSegments } from "./readAloud";

const TTS_URL_FALLBACK = "http://127.0.0.1:8721";
const DEFAULT_EN_VOICE = "af_heart"; // EchoMentor's tutor voice
const DEFAULT_ZH_VOICE = "zf_xiaobei";
const PREFETCH_AHEAD = 2;

type PlayState = "idle" | "loading" | "playing" | "paused";

function load(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* won't persist */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function clipboardText(): Promise<string> {
  try {
    return (await readClipboard()) || "";
  } catch {
    // Outside Tauri (plain browser dev): fall back to the web clipboard
    return navigator.clipboard?.readText?.().catch(() => "") ?? "";
  }
}

export default function ReadAloudPanel({ width }: { width: number }) {
  const [text, setText] = useState(() => load("readAloud.text", ""));
  const [mode, setMode] = useState<"edit" | "read">("edit");
  const [playState, setPlayState] = useState<PlayState>("idle");
  const [current, setCurrent] = useState(-1);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const [enVoice, setEnVoice] = useState(() => load("readAloud.enVoice", DEFAULT_EN_VOICE));
  const [zhVoice, setZhVoice] = useState(() => load("readAloud.zhVoice", DEFAULT_ZH_VOICE));
  const [speed, setSpeed] = useState(() => Number(load("readAloud.speed", "1")) || 1);
  const [voices, setVoices] = useState<string[]>([]);

  useEffect(() => save("readAloud.text", text), [text]);

  const segments = useMemo(() => splitSegments(text), [text]);
  // Highlight units: a list item (possibly several sentences) or one sentence
  const groups = useMemo(() => {
    const gs: { start: number; end: number; first: number }[] = [];
    segments.forEach((seg, i) => {
      const g = gs[seg.group];
      if (g) g.end = seg.end;
      else gs[seg.group] = { start: seg.start, end: seg.end, first: i };
    });
    return gs;
  }, [segments]);
  const currentGroup = current >= 0 ? segments[current]?.group ?? -1 : -1;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const settingsRef = useRef({ enVoice, zhVoice, speed });
  settingsRef.current = { enVoice, zhVoice, speed };

  // ---- TTS engine -----------------------------------------------------------
  const ttsUrlRef = useRef<string | null>(null);
  const readyRef = useRef<Promise<string> | null>(null);

  const ensureEngine = (): Promise<string> => {
    if (readyRef.current) return readyRef.current;
    readyRef.current = (async () => {
      let url = TTS_URL_FALLBACK;
      try {
        url = await invoke<string>("ensure_tts_server");
      } catch (e) {
        // Not in Tauri, or the server couldn't be spawned: still try in case one is running
        console.warn("ensure_tts_server:", e);
      }
      setStatus("Starting voice engine…");
      for (let i = 0; i < 120; i++) {
        try {
          const res = await fetch(`${url}/health`);
          if (res.ok) {
            const data = await res.json();
            setVoices(data.voices || []);
            ttsUrlRef.current = url;
            setStatus("");
            return url;
          }
        } catch {
          /* not up yet */
        }
        await sleep(500);
      }
      throw new Error("Voice engine did not start (see ~/.cache/smart-voice-terminal/tts-server.log)");
    })();
    readyRef.current.catch(() => {
      readyRef.current = null; // allow a retry
      setStatus("");
    });
    return readyRef.current;
  };

  // ---- Playback ---------------------------------------------------------------
  // Each play run gets a generation number; stopping bumps it so stale async work bails out
  const genRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const endWaitRef = useRef<(() => void) | null>(null);
  const cacheRef = useRef(new Map<number, Promise<string>>());

  const clearCache = () => {
    for (const p of cacheRef.current.values()) p.then(URL.revokeObjectURL, () => {});
    cacheRef.current = new Map();
  };

  const fetchSegment = (idx: number): Promise<string> => {
    const cached = cacheRef.current.get(idx);
    if (cached) return cached;
    const seg = segmentsRef.current[idx];
    const { enVoice, zhVoice, speed } = settingsRef.current;
    const p = (async () => {
      const url = await ensureEngine();
      const res = await fetch(`${url}/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: seg.speech,
          voice: seg.cjk ? zhVoice : enVoice,
          lang: seg.cjk ? "cmn" : enVoice.startsWith("b") ? "en-gb" : "en-us",
          speed,
        }),
      });
      if (!res.ok) {
        const msg = await res.json().catch(() => ({}));
        throw new Error(msg.error || `TTS failed (${res.status})`);
      }
      return URL.createObjectURL(await res.blob());
    })();
    cacheRef.current.set(idx, p);
    p.catch(() => cacheRef.current.delete(idx));
    return p;
  };

  const nextSpeakable = (from: number, dir = 1) => {
    const segs = segmentsRef.current;
    for (let i = from; i >= 0 && i < segs.length; i += dir) if (segs[i].speech) return i;
    return -1;
  };

  const stopAudio = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    endWaitRef.current?.();
    endWaitRef.current = null;
  };

  const stop = () => {
    genRef.current++;
    stopAudio();
    clearCache();
    setPlayState("idle");
    setCurrent(-1);
  };

  const playFrom = async (start: number) => {
    const gen = ++genRef.current;
    stopAudio();
    clearCache();
    setError("");
    setMode("read");

    let idx = nextSpeakable(Math.max(0, start));
    while (idx !== -1) {
      setCurrent(idx);
      // Synthesize the next sentences while this one plays
      for (let k = 1, j = idx; k <= PREFETCH_AHEAD; k++) {
        j = nextSpeakable(j + 1);
        if (j === -1) break;
        fetchSegment(j).catch(() => {});
      }
      if (!cacheRef.current.has(idx)) setPlayState("loading");
      let url: string;
      try {
        url = await fetchSegment(idx);
      } catch (e: any) {
        if (gen !== genRef.current) return;
        setError(String(e.message || e));
        setPlayState("idle");
        return;
      }
      if (gen !== genRef.current) return;

      const audio = new Audio(url);
      audioRef.current = audio;
      await new Promise<void>((resolve) => {
        endWaitRef.current = resolve;
        audio.onended = () => resolve();
        audio.onerror = () => resolve();
        audio.play().then(
          () => gen === genRef.current && setPlayState("playing"),
          (e) => {
            setError(`Audio playback failed: ${e}`);
            resolve();
          }
        );
      });
      if (gen !== genRef.current) return;
      // Free this sentence's audio; replaying it later re-synthesizes
      URL.revokeObjectURL(url);
      cacheRef.current.delete(idx);
      idx = nextSpeakable(idx + 1);
    }
    setPlayState("idle");
    setCurrent(-1);
  };

  const pauseResume = () => {
    const a = audioRef.current;
    if (playState === "playing" && a) {
      a.pause();
      setPlayState("paused");
    } else if (playState === "paused" && a) {
      a.play();
      setPlayState("playing");
    }
  };

  // Previous / next highlight unit (list item or sentence)
  const skip = (dir: 1 | -1) => {
    if (currentGroup < 0) return;
    for (let g = currentGroup + dir; g >= 0 && g < groups.length; g += dir) {
      const first = groups[g].first;
      const target = nextSpeakable(first);
      if (target !== -1 && segments[target].group === g) return playFrom(first);
    }
  };

  // Stop on unmount (panel closed)
  useEffect(() => () => stop(), []);

  // Settings changed mid-read: restart the current sentence so it takes effect now
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (current >= 0 && playState !== "paused") playFrom(current);
    else clearCache();
  }, [enVoice, zhVoice, speed]);

  // Keep the spoken sentence in view
  const currentRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [currentGroup]);

  // ---- Text input -----------------------------------------------------------
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const replaceText = (t: string) => {
    stop();
    setText(t);
    setMode("edit");
  };

  const editMode = () => {
    stop();
    setMode("edit");
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  // Middle click pastes the clipboard (what the terminal selection copied), like the terminal.
  // preventDefault stops WebKitGTK's own PRIMARY-selection paste, which would paste twice.
  const onEditorMouseUp = async (e: React.MouseEvent<HTMLTextAreaElement>) => {
    if (e.button !== 1) return;
    e.preventDefault();
    const clip = await clipboardText();
    const ta = textareaRef.current;
    if (!clip || !ta) return;
    const s = ta.selectionStart;
    const next = ta.value.slice(0, s) + clip + ta.value.slice(ta.selectionEnd);
    setText(next);
    requestAnimationFrame(() => ta.setSelectionRange(s + clip.length, s + clip.length));
  };

  // In the reading view, a paste replaces the whole text
  const pasteReplace = async () => {
    const clip = await clipboardText();
    if (clip) replaceText(clip);
  };

  const onReaderMouseUp = (e: React.MouseEvent) => {
    if (e.button !== 1) return;
    e.preventDefault();
    pasteReplace();
  };

  const onReaderKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey && e.code === "KeyV") {
      e.preventDefault();
      pasteReplace();
    } else if (e.key === "Escape") {
      e.preventDefault();
      stop();
    } else if (e.key === " ") {
      e.preventDefault();
      if (playState === "idle") playFrom(0);
      else pauseResume();
    }
  };

  const onEditorKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey && e.key === "Enter") {
      e.preventDefault();
      if (segments.some((s) => s.speech)) playFrom(0);
    }
  };

  const enVoices = voices.filter((v) => /^[ab][fm]_/.test(v));
  const zhVoices = voices.filter((v) => /^z[fm]_/.test(v));
  const voiceOptions = (list: string[], value: string) => (list.includes(value) ? list : [value, ...list]);
  const hasSpeech = segments.some((s) => s.speech);
  const busy = playState !== "idle";

  // ---- Render -----------------------------------------------------------------
  const renderReader = () => {
    const parts: React.ReactNode[] = [];
    let pos = 0;
    groups.forEach((g, i) => {
      if (g.start > pos) parts.push(text.slice(pos, g.start));
      const cls = i === currentGroup ? "ra-seg current" : currentGroup >= 0 && i < currentGroup ? "ra-seg done" : "ra-seg";
      parts.push(
        <span
          key={i}
          ref={i === currentGroup ? currentRef : undefined}
          className={cls}
          onClick={() => playFrom(g.first)}
          title="Read from here"
        >
          {text.slice(g.start, g.end)}
        </span>
      );
      pos = g.end;
    });
    if (pos < text.length) parts.push(text.slice(pos));
    return parts;
  };

  return (
    <div className="ra-panel" style={{ width }}>
      <div className="ra-header">
        <h2>
          <BookOpenText size={17} color="#facc15" />
          <span>Read Aloud</span>
        </h2>
        <div className="ra-header-actions">
          <button className="header-action-btn" onClick={pasteReplace} title="Replace the text with the clipboard">
            <ClipboardPaste size={11} />
            Paste
          </button>
          {mode === "read" ? (
            <button className="header-action-btn" onClick={editMode} title="Stop and edit the text">
              <Pencil size={11} />
              Edit
            </button>
          ) : (
            text && (
              <button className="header-action-btn" onClick={() => replaceText("")} title="Clear text">
                <Trash2 size={11} />
                Clear
              </button>
            )
          )}
        </div>
      </div>

      <div className="ra-body">
        {mode === "edit" ? (
          <textarea
            ref={textareaRef}
            className="ra-editor"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onMouseUp={onEditorMouseUp}
            onKeyDown={onEditorKeyDown}
            placeholder={
              "Paste text to read aloud:\n• middle-click here, or Ctrl+V\n• select text in the terminal first (it's copied automatically)\n\nCtrl+Enter starts reading."
            }
            spellCheck={false}
          />
        ) : (
          <div
            className="ra-reader"
            tabIndex={0}
            onMouseUp={onReaderMouseUp}
            onKeyDown={onReaderKeyDown}
            onDoubleClick={editMode}
          >
            {renderReader()}
          </div>
        )}
      </div>

      <div className="ra-controls">
        <div className="ra-transport">
          <button className="ra-icon-btn" onClick={() => skip(-1)} disabled={current < 0} title="Previous sentence">
            <SkipBack size={15} />
          </button>
          {playState === "idle" ? (
            <button
              className="ra-speak-btn"
              onClick={() => playFrom(0)}
              disabled={!hasSpeech}
              title="Read the text aloud (Ctrl+Enter)"
            >
              <Play size={17} />
              <span>Speak</span>
            </button>
          ) : (
            <button
              className="ra-speak-btn active"
              onClick={pauseResume}
              disabled={playState === "loading"}
              title="Pause / resume (Space)"
            >
              {playState === "loading" ? (
                <Loader2 size={17} style={{ animation: "spin 1.5s linear infinite" }} />
              ) : playState === "paused" ? (
                <Play size={17} />
              ) : (
                <Pause size={17} />
              )}
              <span>{playState === "loading" ? "Preparing…" : playState === "paused" ? "Resume" : "Pause"}</span>
            </button>
          )}
          <button className="ra-icon-btn" onClick={stop} disabled={!busy} title="Stop (Esc)">
            <Square size={14} />
          </button>
          <button className="ra-icon-btn" onClick={() => skip(1)} disabled={current < 0} title="Next sentence">
            <SkipForward size={15} />
          </button>
        </div>

        <div className="ra-settings">
          <label title="Voice for English sentences">
            EN
            <select
              className="model-select"
              value={enVoice}
              onChange={(e) => {
                setEnVoice(e.target.value);
                save("readAloud.enVoice", e.target.value);
              }}
            >
              {voiceOptions(enVoices, enVoice).map((v) => (
                <option key={v} value={v}>
                  {v}
                  {v === DEFAULT_EN_VOICE ? " ★" : ""}
                </option>
              ))}
            </select>
          </label>
          <label title="Voice for Chinese sentences">
            中文
            <select
              className="model-select"
              value={zhVoice}
              onChange={(e) => {
                setZhVoice(e.target.value);
                save("readAloud.zhVoice", e.target.value);
              }}
            >
              {voiceOptions(zhVoices, zhVoice).map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label title="Speaking speed">
            Speed
            <select
              className="model-select"
              value={String(speed)}
              onChange={(e) => {
                setSpeed(Number(e.target.value));
                save("readAloud.speed", e.target.value);
              }}
            >
              {[0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.5].map((s) => (
                <option key={s} value={String(s)}>
                  {s}×
                </option>
              ))}
            </select>
          </label>
        </div>

        {(status || error) && <div className={`ra-status ${error ? "error" : ""}`}>{error || status}</div>}
        {!status && !error && mode === "read" && (
          <div className="ra-status">
            {currentGroup >= 0 ? `Part ${currentGroup + 1} / ${groups.length}` : `${groups.length} parts`} · click a
            sentence or list item to read from there
          </div>
        )}
      </div>
    </div>
  );
}
