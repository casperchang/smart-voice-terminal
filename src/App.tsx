import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
  Mic,
  MicOff,
  Copy,
  Send,
  Loader2,
  RefreshCw,
  Trash2,
  Undo2,
  Cpu,
  Terminal as TerminalIcon,
  BookOpenText,
  Moon,
  Sun,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { writeText as writeClipboard, readText as readClipboard } from "@tauri-apps/plugin-clipboard-manager";
import "@xterm/xterm/css/xterm.css";
import { refineDraft, preloadModel, diffWords } from "./refine";
import { BACKENDS, LOCAL, modelLabel, probeBackend, withFallbacks, type Backend } from "./backends";
import { formatTranscript, normalizeCJK, hasCJK } from "./transcript";
import ReadAloudPanel from "./ReadAloudPanel";
import { TERMINAL_THEMES, applyTheme, type ThemeName } from "./theme";
import "./App.css";
import "./light.css";

const WHISPER_LANGUAGES: { code: string; label: string }[] = [
  { code: "auto", label: "Auto-detect" },
  { code: "en", label: "English" },
  { code: "zh", label: "Chinese (Traditional)" },
  { code: "zh-hans", label: "Chinese (Simplified)" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
];

// Whisper copies the style of its prompt: a short punctuated Chinese sentence with
// spaced English words makes it punctuate Chinese and keep English words intact.
// (Checked: it doesn't affect English speech.) The script also picks 繁/简 output.
const CHINESE_STYLE_PROMPT: Record<string, string> = {
  traditional: "好的，我們開始吧。請用 Python 檢查 Command Line 的輸出。",
  simplified: "好的，我们开始吧。请用 Python 检查 Command Line 的输出。",
};

// whisper only knows "zh"; the Simplified/Traditional choice is made through the prompt
const whisperLanguageCode = (lang: string) => (lang.startsWith("zh") ? "zh" : lang);

// Build a Whisper initial prompt from terminal text so commands, file names and
// identifiers visible on screen are more likely to be recognised correctly.
function buildWhisperPrompt(context: string, language: string, myTerms: string[] = []): string {
  const style =
    language === "zh-hans"
      ? CHINESE_STYLE_PROMPT.simplified
      : language === "zh" || language === "auto"
        ? CHINESE_STYLE_PROMPT.traditional
        : "";
  const words = context.match(/[A-Za-z_][\w.\-/]{2,}/g) || [];
  const seen = new Set<string>();
  const vocab: string[] = [];
  // Walk newest-first so the most recent terms survive the length cap
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i].replace(/[.\-/]+$/, "");
    const key = w.toLowerCase();
    if (w.length < 3 || w.length > 40 || seen.has(key)) continue;
    seen.add(key);
    vocab.push(w);
    if (vocab.join(", ").length > 300) break;
  }
  const terms = [...myTerms, ...vocab.reverse().filter((w) => !myTerms.some((t) => t.toLowerCase() === w.toLowerCase()))];
  const names = terms.length ? `Terminal names: ${terms.join(", ")}.` : "";
  return [style, names].filter(Boolean).join(" ");
}

// Persisted UI settings; storage can be unavailable, in which case defaults apply
function loadSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function saveSetting(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* setting just won't persist */
  }
}

// Hold to talk; F12 is unused by common TUIs (htop uses F9/F10, mc uses F8)
const PTT_KEY = "F12";
const PTT_TAP_MS = 300;

// Strip control characters (incl. ESC and C1 codes) so LLM output can't inject
// terminal escape sequences; keeps tabs and newlines, trims trailing blank lines.
function sanitizeForTerminal(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/\s+$/, "");
}

const READ_PANEL_MIN = 260;
const READ_PANEL_MAX = 900;

// A speech model, as reported by the app (see STT_MODELS in lib.rs)
type SttModel = { id: string; label: string };

// The server + model that refinements go to
type LlmTarget = { backend: Backend; model: string };

// The model chosen for this server if still installed, else the best preferred one, else the first
function pickModel(backend: Backend, installed: string[]): string {
  const saved = loadSetting(backend.modelKey);
  return (
    (saved && installed.includes(saved) ? saved : undefined) ??
    backend.preferred.find((m) => installed.includes(m)) ??
    installed[0] ??
    saved ??
    backend.preferred[0]
  );
}

function App() {
  // Light (report style) or the original dark look; switching keeps the terminal session
  const [theme, setTheme] = useState<ThemeName>(() => (loadSetting("theme") === "dark" ? "dark" : "light"));
  useLayoutEffect(() => {
    applyTheme(theme);
    // On the first run the terminal doesn't exist yet: it is created with this theme below
    if (termInstance.current) Object.assign(termInstance.current.options, TERMINAL_THEMES[theme]);
  }, [theme]);
  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    saveSetting("theme", next);
  };

  // Left read-aloud panel: open/closed and width, remembered between runs
  const [readPanelOpen, setReadPanelOpen] = useState(() => loadSetting("readPanelOpen") === "true");
  const [readPanelWidth, setReadPanelWidth] = useState(() => Number(loadSetting("readPanelWidth")) || 380);
  const toggleReadPanel = () => {
    setReadPanelOpen((open) => {
      saveSetting("readPanelOpen", String(!open));
      return !open;
    });
  };
  const startPanelResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = readPanelWidth;
    let w = startW;
    const onMove = (ev: MouseEvent) => {
      w = Math.min(READ_PANEL_MAX, Math.max(READ_PANEL_MIN, startW + ev.clientX - startX));
      setReadPanelWidth(w);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.classList.remove("resizing");
      saveSetting("readPanelWidth", String(w));
    };
    document.body.classList.add("resizing");
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const terminalRef = useRef<HTMLDivElement>(null);
  const termInstance = useRef<Terminal | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStatus, setProcessingStatus] = useState("");
  const [sttDraft, setSttDraft] = useState("");
  const [transcribedText, setTranscribedText] = useState("");

  // Independent Terminal Context Preview/Summary Box
  const [terminalContext, setTerminalContext] = useState<string>("");
  const terminalContextRef = useRef("");
  terminalContextRef.current = terminalContext;
  const [sendNotice, setSendNotice] = useState("");
  useEffect(() => setSendNotice(""), [transcribedText]);

  // Which server runs the LLM, and whether it answers. The ref is what the recording flow
  // reads (never stale); the state drives the UI.
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [target, setTargetState] = useState<LlmTarget>(() => ({
    backend: BACKENDS[0],
    model: pickModel(BACKENDS[0], []),
  }));
  const targetRef = useRef(target);
  const setTarget = (t: LlmTarget) => {
    targetRef.current = t;
    setTargetState(t);
  };
  const [llmOnline, setLlmOnline] = useState<boolean | null>(null);
  const [backendNotice, setBackendNotice] = useState("");
  // Pending machine selection; a refinement waits for it instead of using a server not checked yet
  const selectionRef = useRef<Promise<void>>(Promise.resolve());
  const selectionId = useRef(0);

  // Whisper settings
  const [sttLanguage, setSttLanguage] = useState<string>(() => loadSetting("sttLanguage") || "auto");
  const [sttModels, setSttModels] = useState<SttModel[]>([]);
  const [sttModel, setSttModel] = useState<string>(() => loadSetting("sttModel") || "whisper");
  const sttModelLabel = sttModels.find((m) => m.id === sttModel)?.label ?? "Whisper.cpp";

  const changeSttModel = (id: string) => {
    setSttModel(id);
    saveSetting("sttModel", id);
    invoke("prepare_stt", { sttModel: id }).catch(console.error);
  };

  const changeSttLanguage = (lang: string) => {
    setSttLanguage(lang);
    saveSetting("sttLanguage", lang);
  };

  // LLM refinement: on/off, last raw LLM output (for the diff), and any error
  const [refineEnabled, setRefineEnabled] = useState(() => loadSetting("refineEnabled") !== "false");
  const [llmOutput, setLlmOutput] = useState<string | null>(null);
  const [refineError, setRefineError] = useState("");

  // User's own names/terms (e.g. "Antigravity, Claude Code"), fed to Whisper and the LLM
  const [myTerms, setMyTerms] = useState(() => loadSetting("myTerms") || "");
  const changeMyTerms = (value: string) => {
    setMyTerms(value);
    saveSetting("myTerms", value);
  };
  const myTermsList = myTerms
    .split(/[,，\n]/)
    .map((t) => t.trim())
    .filter(Boolean);

  // Review box: show the raw transcript instead of the change view
  const [showRawDraft, setShowRawDraft] = useState(false);

  const changeRefineEnabled = (on: boolean) => {
    setRefineEnabled(on);
    saveSetting("refineEnabled", String(on));
  };

  const changeModel = (model: string) => {
    const { backend } = targetRef.current;
    setTarget({ backend, model });
    saveSetting(backend.modelKey, model);
  };

  // Use `wanted` if it answers, else the first fallback that does
  const selectBackend = (wanted: Backend): Promise<void> => {
    const id = ++selectionId.current;
    const run = async () => {
      setLlmOnline(null);
      const problems: string[] = [];
      for (const backend of withFallbacks(wanted)) {
        try {
          const models = await probeBackend(backend);
          if (id !== selectionId.current) return; // a newer selection took over
          setAvailableModels(models);
          setTarget({ backend, model: pickModel(backend, models) });
          setLlmOnline(true);
          setBackendNotice(problems.length ? `${problems.join("; ")}. Using ${backend.label}.` : "");
          // The first load can outlast the refinement timeout, so start it right away
          if (backend !== LOCAL) preloadModel(backend, targetRef.current.model);
          return;
        } catch (e: any) {
          if (id !== selectionId.current) return;
          console.warn(`${backend.label}:`, e);
          problems.push(`${backend.label}: ${e.message || e}`);
        }
      }
      setAvailableModels([]);
      setTarget({ backend: LOCAL, model: pickModel(LOCAL, []) });
      setLlmOnline(false);
      setBackendNotice(problems.join("; "));
    };
    selectionRef.current = run();
    return selectionRef.current;
  };

  useEffect(() => {
    selectBackend(BACKENDS[0]);
    invoke<SttModel[]>("stt_models")
      .then((models) => {
        setSttModels(models);
        // The saved model may have been removed since
        const id = models.find((m) => m.id === sttModel)?.id ?? models[0].id;
        setSttModel(id);
        return invoke("prepare_stt", { sttModel: id });
      })
      .catch(console.error);
  }, []);

  // Extract recent lines from terminal buffer for LLM context
  const getTerminalContext = (): string => {
    if (!termInstance.current) return "";
    const buffer = termInstance.current.buffer.active;
    const totalLines = buffer.length;
    const start = Math.max(0, totalLines - 35);
    const lines: string[] = [];

    for (let i = start; i < totalLines; i++) {
      const line = buffer.getLine(i);
      if (line) {
        const str = line.translateToString(true);
        if (str.trim()) {
          lines.push(str);
        }
      }
    }
    return lines.slice(-25).join("\n");
  };

  const syncTerminalContext = () => {
    const ctx = getTerminalContext();
    setTerminalContext(ctx || "(Terminal is empty)");
  };

  useEffect(() => {
    if (!terminalRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'Consolas, "DejaVu Sans Mono", monospace',
      fontSize: 14,
      // Extra line spacing so underscores ('_') at the bottom of a cell aren't clipped by the next row
      lineHeight: 1.2,
      ...TERMINAL_THEMES[theme],
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    term.open(terminalRef.current);
    fitAddon.fit();
    termInstance.current = term;

    term.onData((data) => {
      invoke("pty_write", { data }).catch(console.error);
      // Enter or Ctrl+C ends the line being built from voice sends
      if (/[\r\x03]/.test(data)) lastSentRef.current = null;
    });

    const handleResize = () => {
      fitAddon.fit();
      invoke("pty_resize", { rows: term.rows, cols: term.cols }).catch(console.error);
    };
    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(terminalRef.current);

    // StrictMode mounts effects twice; anything resolving after cleanup must bail out
    let disposed = false;
    let unlistenOutput: (() => void) | null = null;
    let contextTimer: ReturnType<typeof setTimeout> | undefined;

    const setupPty = async () => {
      const unlisten = await listen<string>("pty-output", (event) => {
        term.write(event.payload);
      });
      if (disposed) {
        unlisten();
        return;
      }
      unlistenOutput = unlisten;

      await invoke("init_pty").catch(console.error);
      if (disposed) return;
      // PTY exists only now; sync its size with the fitted terminal
      handleResize();
      if (term.buffer.active.cursorY <= 1) {
        await invoke("pty_write", { data: "\r" }).catch(console.error);
      }

      // Initial capture of terminal context once connected
      contextTimer = setTimeout(() => {
        syncTerminalContext();
      }, 700);
    };
    setupPty().catch(console.error);

    const copyToClipboard = (text: string) => {
      writeClipboard(text).catch((err) => console.error("Failed to write clipboard", err));
    };
    const pasteFromClipboard = async () => {
      try {
        const text = await readClipboard();
        // term.paste honours bracketed-paste mode, so multi-line text isn't run line by line
        if (text) term.paste(text);
      } catch (err) {
        console.error("Failed to read clipboard", err);
      }
    };

    // 1. Auto-copy to the system clipboard on mouse selection (debounced while dragging)
    let selectionTimer: ReturnType<typeof setTimeout> | undefined;
    term.onSelectionChange(() => {
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        const selection = term.getSelection();
        if (selection) copyToClipboard(selection);
      }, 150);
    });

    // 2. Middle click to paste. preventDefault stops WebKitGTK's own middle-click paste of the
    // PRIMARY selection (xterm.js sets it on Linux), which xterm would paste a second time.
    const host = terminalRef.current;
    const handleMouseUp = (e: MouseEvent) => {
      if (e.button !== 1) return;
      e.preventDefault();
      pasteFromClipboard();
    };
    host.addEventListener("mouseup", handleMouseUp);

    // 3. Ctrl+Shift+C / Ctrl+Shift+V. Returning false only stops xterm; preventDefault also
    // stops WebKitGTK's native copy/paste for the key, or the text would be pasted twice.
    term.attachCustomKeyEventHandler((arg) => {
      if (arg.ctrlKey && arg.shiftKey && arg.type === "keydown") {
        if (arg.code === "KeyC") {
          arg.preventDefault();
          const selection = term.getSelection();
          if (selection) copyToClipboard(selection);
          return false;
        }
        if (arg.code === "KeyV") {
          arg.preventDefault();
          pasteFromClipboard();
          return false;
        }
      }
      return true;
    });

    return () => {
      disposed = true;
      clearTimeout(selectionTimer);
      clearTimeout(contextTimer);
      resizeObserver.disconnect();
      host.removeEventListener("mouseup", handleMouseUp);
      if (unlistenOutput) unlistenOutput();
      term.dispose();
    };
  }, []);

  const refineWithLLM = async (draft: string, context: string) => {
    setIsProcessing(true);
    try {
      await selectionRef.current;
      const { backend: chosen, model: chosenModel } = targetRef.current;
      const refineOn = (backend: Backend, model: string) => {
        setProcessingStatus(`Refining with ${modelLabel(model)} (${backend.label})...`);
        return refineDraft(backend, model, draft, context, myTermsList);
      };
      let llm = "";
      let error: any = null;
      for (const backend of withFallbacks(chosen)) {
        try {
          llm =
            backend === chosen
              ? await refineOn(backend, chosenModel)
              : await refineOn(backend, pickModel(backend, await probeBackend(backend)));
          error = null;
          break;
        } catch (e: any) {
          console.warn(`${backend.label} failed:`, e);
          // Finish this draft on the next server; meanwhile check which one to use from now on
          if (backend === chosen) selectBackend(chosen);
          error = error ?? e;
        }
      }
      if (error) throw error;
      // Keep Chinese/English spacing and full-width punctuation consistent with the draft
      const refined = hasCJK(llm) ? normalizeCJK(llm) : llm;
      setLlmOutput(refined);
      setTranscribedText(refined);
    } catch (e: any) {
      console.error("LLM Refinement failed:", e);
      // Fall back to the raw draft; never put error text where it could be sent to the terminal
      setRefineError(`LLM error: ${e.message || e}. Using raw draft.`);
      setTranscribedText(draft);
    } finally {
      setIsProcessing(false);
      setProcessingStatus("");
    }
  };

  // Recording lifecycle lives in refs so the push-to-talk key handler never sees stale state
  const phaseRef = useRef<"idle" | "starting" | "recording" | "busy">("idle");
  const stopAfterStartRef = useRef(false);
  const recordCtxRef = useRef("");

  const startRecording = async () => {
    if (phaseRef.current !== "idle") return;
    phaseRef.current = "starting";
    try {
      // Automatically sync fresh terminal context right when recording starts
      const freshCtx = getTerminalContext();
      recordCtxRef.current = freshCtx;
      setTerminalContext(freshCtx);
      // Load the LLM while the user is speaking (it is unloaded after 30 idle minutes)
      if (refineEnabled) {
        selectionRef.current.then(() => preloadModel(targetRef.current.backend, targetRef.current.model));
      }

      await invoke("start_recording", { sttModel });
      phaseRef.current = "recording";
      setIsRecording(true);
      setProcessingStatus("Recording audio...");
    } catch (e) {
      console.error("Failed to start recording:", e);
      phaseRef.current = "idle";
      stopAfterStartRef.current = false;
      return;
    }
    // Key was released before arecord had started
    if (stopAfterStartRef.current) {
      stopAfterStartRef.current = false;
      await stopAndTranscribe();
    }
  };

  const stopAndTranscribe = async () => {
    if (phaseRef.current === "starting") {
      stopAfterStartRef.current = true;
      return;
    }
    if (phaseRef.current !== "recording") return;
    phaseRef.current = "busy";

    // Use the (possibly user-edited) context box if it was touched, else the capture from start
    const ctx = terminalContextRef.current || recordCtxRef.current;
    setIsRecording(false);
    setIsProcessing(true);
    setLlmOutput(null);
    setRefineError("");
    setShowRawDraft(false);
    setProcessingStatus(`Transcribing speech (${sttModelLabel})...`);
    try {
      const text = await invoke<string>("stop_recording_and_transcribe", {
        language: whisperLanguageCode(sttLanguage),
        prompt: buildWhisperPrompt(ctx, sttLanguage, myTermsList),
        sttModel,
      });
      const draft = formatTranscript(text || "");
      if (!draft) {
        setSttDraft("(No speech detected)");
        setTranscribedText("");
        setIsProcessing(false);
        setProcessingStatus("");
        return;
      }
      setSttDraft(draft);
      if (refineEnabled) {
        await refineWithLLM(draft, ctx);
      } else {
        setTranscribedText(draft);
        setIsProcessing(false);
        setProcessingStatus("");
      }
    } catch (e: any) {
      console.error("Transcription failed:", e);
      setTranscribedText("Transcription failed: " + (e.message || e));
      setIsProcessing(false);
      setProcessingStatus("");
    } finally {
      phaseRef.current = "idle";
    }
  };

  const toggleRecording = () => {
    if (phaseRef.current === "idle") startRecording();
    else stopAndTranscribe();
  };

  const pttRef = useRef({ start: startRecording, stop: stopAndTranscribe });
  pttRef.current = { start: startRecording, stop: stopAndTranscribe };

  // Push-to-talk: hold PTT_KEY to record, release to transcribe.
  // A quick tap latches recording on; the next press stops it.
  useEffect(() => {
    let held = false;
    let latched = false;
    let pressedAt = 0;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== PTT_KEY) return;
      // Capture phase + stopPropagation keeps the key away from xterm and the shell
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (latched || phaseRef.current === "recording" || phaseRef.current === "starting") {
        latched = false;
        pttRef.current.stop();
        return;
      }
      if (phaseRef.current !== "idle") return;
      held = true;
      pressedAt = Date.now();
      pttRef.current.start();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== PTT_KEY) return;
      e.preventDefault();
      e.stopPropagation();
      if (!held) return;
      held = false;
      if (Date.now() - pressedAt < PTT_TAP_MS) {
        latched = true;
        return;
      }
      pttRef.current.stop();
    };

    // Losing focus mid-hold means we'd never see the keyup
    const onBlur = () => {
      if (!held) return;
      held = false;
      pttRef.current.stop();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const handleCopy = () => {
    if (transcribedText) {
      writeClipboard(transcribedText).catch(console.error);
    }
  };

  // Text sent since the user last pressed Enter, so consecutive sends can be joined
  const lastSentRef = useRef<string | null>(null);

  // Insert the text at the terminal prompt without pressing Enter, so several
  // dictations can be sent one after another and submitted together.
  const handleSendDirectly = () => {
    const term = termInstance.current;
    let text = sanitizeForTerminal(transcribedText);
    if (!term || !text) return;

    if (text.includes("\n") && !term.modes.bracketedPasteMode) {
      // Without bracketed paste the shell would execute every line immediately
      setSendNotice("Multi-line text not sent: the shell doesn't support bracketed paste. Use Copy instead.");
      return;
    }

    // Joining onto an earlier send: a space between English pieces, nothing for Chinese
    const prev = lastSentRef.current;
    if (prev !== null && !hasCJK(prev.slice(-1)) && !hasCJK(text[0])) text = " " + text;

    // term.paste uses bracketed paste when the app supports it, so nothing runs early
    term.paste(text);
    lastSentRef.current = text;
    setSendNotice("Inserted — send more, or press Enter in the terminal to submit.");
    term.focus();
  };


  const handleClear = () => {
    setTranscribedText("");
    setSttDraft("");
    setLlmOutput(null);
    setRefineError("");
  };

  const handleUseRaw = () => {
    setTranscribedText(sttDraft);
  };

  // Change view between the raw draft and the LLM output (null: no changes or too long to diff)
  const reviewDiff = llmOutput !== null && llmOutput !== sttDraft ? diffWords(sttDraft, llmOutput) : null;
  const isPunct = (t: string) => /^[\s，。？！、；：,.?!;:…]+$/.test(t);
  // Count edit groups: a run of removed/added word tokens ("Cloud" -> "Claude") is one fix
  let wordFixes = 0;
  let inEdit = false;
  for (const t of reviewDiff ?? []) {
    if (t.kind === "same" && !/^\s+$/.test(t.text)) inEdit = false;
    else if (t.kind !== "same" && !isPunct(t.text)) {
      if (!inEdit) wordFixes++;
      inEdit = true;
    }
  }
  const punctChanged = reviewDiff?.some((t) => t.kind !== "same" && isPunct(t.text)) ?? false;
  const reviewSummary =
    [wordFixes ? `${wordFixes} word fix${wordFixes > 1 ? "es" : ""}` : "", punctChanged ? "punctuation adjusted" : ""]
      .filter(Boolean)
      .join(" · ") || "Text changed";

  return (
    <div className="container">
      {/* Far left: activity bar with the read-aloud panel toggle (like an IDE side bar) */}
      <div className="activity-bar">
        <button
          className={`activity-btn ${readPanelOpen ? "active" : ""}`}
          onClick={toggleReadPanel}
          title={readPanelOpen ? "Hide Read Aloud panel" : "Show Read Aloud panel"}
        >
          <BookOpenText size={20} />
        </button>
        <button
          className="activity-btn"
          onClick={toggleTheme}
          title={theme === "light" ? "Switch to the dark theme" : "Switch to the light theme"}
        >
          {theme === "light" ? <Moon size={19} /> : <Sun size={19} />}
        </button>
      </div>

      {/* Left: Read Aloud (paste text, listen with sentence highlighting) */}
      {readPanelOpen && (
        <>
          <ReadAloudPanel width={readPanelWidth} />
          <div className="panel-resizer" onMouseDown={startPanelResize} title="Drag to resize" />
        </>
      )}

      {/* Middle: Terminal */}
      <div className="terminal-container">
        <div className="terminal-host" ref={terminalRef} />
      </div>

      {/* Right: Voice Agent */}
      <div className="sidebar">
        {/* Header */}
        <div className="header">
          <div className="header-top">
            <h2>
              <Cpu size={18} color="#38bdf8" />
              <span>Voice Agent</span>
            </h2>
            <div className={`status-badge ${llmOnline === null ? "checking" : llmOnline ? "online" : "offline"}`}>
              <span className="status-dot" />
              <span>
                {llmOnline === null ? "Checking..." : llmOnline ? "LLM Online" : "LLM Offline"}
              </span>
            </div>
          </div>

          <div className="model-selector-row">
            <span className="model-label">Run on:</span>
            <select
              className="model-select"
              value={target.backend.id}
              onChange={(e) => selectBackend(BACKENDS.find((b) => b.id === e.target.value) ?? LOCAL)}
              title="Server that runs the LLM. Every start tries the first one, then the next on this machine."
            >
              {BACKENDS.map((b, i) => (
                <option key={b.id} value={b.id}>
                  {b.label}
                  {i === 0 ? " (default)" : ""}
                </option>
              ))}
            </select>
          </div>
          {backendNotice && <div className="backend-notice">{backendNotice}</div>}

          <div className="model-selector-row">
            <span className="model-label">Model:</span>
            <select
              className="model-select"
              value={target.model}
              onChange={(e) => changeModel(e.target.value)}
            >
              {availableModels.length > 0 ? (
                availableModels.map((m) => (
                  <option key={m} value={m}>
                    {modelLabel(m)} {m === target.backend.preferred[0] ? "★ (Recommended)" : ""}
                  </option>
                ))
              ) : (
                <option value={target.model}>{modelLabel(target.model)}</option>
              )}
            </select>
            <button
              className="refresh-btn"
              onClick={() => selectBackend(target.backend)}
              title="Check this server again and refresh its models"
            >
              <RefreshCw size={13} />
            </button>
          </div>

          <div className="model-selector-row">
            <span className="model-label">Speech:</span>
            <select
              className="model-select"
              value={sttModel}
              onChange={(e) => changeSttModel(e.target.value)}
              title="Model that turns speech into text. The LLM then corrects its output."
            >
              {sttModels.map((m, i) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                  {i === 0 ? " (default)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="model-selector-row">
            <span className="model-label">Language:</span>
            <select
              className="model-select"
              value={sttLanguage}
              onChange={(e) => changeSttLanguage(e.target.value)}
              title="Spoken language (fixing it avoids mis-detection on short clips)"
            >
              {WHISPER_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>

          <label className="refine-toggle" title="Correct misheard words with the LLM before sending">
            <input
              type="checkbox"
              checked={refineEnabled}
              onChange={(e) => changeRefineEnabled(e.target.checked)}
            />
            LLM correction (fixes misheard commands &amp; file names)
          </label>

          <div className="model-selector-row">
            <span className="model-label">My terms:</span>
            <input
              className="terms-input"
              value={myTerms}
              onChange={(e) => changeMyTerms(e.target.value)}
              placeholder="Names you use, e.g. Antigravity, Claude Code, agy"
              title="Comma-separated names/terms. Helps both speech recognition and LLM correction spell them right."
              spellCheck={false}
            />
          </div>
        </div>

        {/* Record Button Section */}
        <div className="recording-section">
          <button
            className={`record-btn ${isRecording ? "recording" : ""}`}
            onClick={toggleRecording}
            disabled={isProcessing && !isRecording}
          >
            {isProcessing && !isRecording ? (
              <Loader2 size={19} style={{ animation: "spin 1.5s linear infinite" }} />
            ) : isRecording ? (
              <MicOff size={19} />
            ) : (
              <Mic size={19} />
            )}
            <span>
              {isRecording
                ? "Stop Recording"
                : isProcessing
                ? processingStatus || "Processing..."
                : "Start Voice Input"}
            </span>
          </button>
          <span className="recording-hint">
            {isRecording
              ? `Recording... release ${PTT_KEY} or click again when finished.`
              : `Hold ${PTT_KEY} to talk · tap to toggle`}
          </span>
        </div>

        {/* Independent Terminal Context Box (Left Panel Summary) */}
        <div className="context-section">
          <div className="section-header">
            <span className="section-label">
              <TerminalIcon size={12} color="#38bdf8" />
              Terminal Context (Sent to LLM)
            </span>
            <button
              className="header-action-btn"
              onClick={syncTerminalContext}
              title="Re-capture latest output from left terminal"
            >
              <RefreshCw size={11} />
              Sync
            </button>
          </div>
          <textarea
            value={terminalContext}
            onChange={(e) => setTerminalContext(e.target.value)}
            placeholder="Latest terminal context from left panel will appear here..."
            className="context-editor"
            spellCheck={false}
          />
        </div>

        {/* Review: what was heard and what the LLM changed. The final text is the editor below. */}
        {sttDraft && (
          <div className="draft-box">
            <div className="draft-header">
              <div className="draft-title">
                {reviewDiff && !showRawDraft ? "Heard → corrected:" : "Heard (raw STT):"}
              </div>
              <div className="draft-actions">
                {reviewDiff && (
                  <button
                    className="header-action-btn"
                    onClick={() => setShowRawDraft((v) => !v)}
                    title="Toggle between the change view and the plain raw transcript"
                  >
                    {showRawDraft ? "Show changes" : "Show raw"}
                  </button>
                )}
                {llmOutput !== null && transcribedText !== sttDraft && (
                  <button
                    className="header-action-btn"
                    onClick={handleUseRaw}
                    title="Put the raw transcript into the editor instead of the corrected text"
                  >
                    <Undo2 size={11} />
                    Use raw
                  </button>
                )}
              </div>
            </div>

            {llmOutput !== null && (
              <div className={`review-summary ${llmOutput === sttDraft ? "unchanged" : ""}`}>
                {llmOutput === sttDraft ? "✓ LLM kept it unchanged" : reviewSummary}
              </div>
            )}

            <div className="draft-body">
              {reviewDiff && !showRawDraft
                ? reviewDiff.map((t, i) =>
                    t.kind === "added" ? (
                      <mark key={i} className="diff-added">
                        {t.text}
                      </mark>
                    ) : t.kind === "removed" ? (
                      <del key={i} className="diff-removed">
                        {t.text}
                      </del>
                    ) : (
                      <span key={i}>{t.text}</span>
                    )
                  )
                : sttDraft}
            </div>

            {reviewDiff && !showRawDraft && (
              <div className="diff-legend">
                <del className="diff-removed">heard</del> → <mark className="diff-added">corrected</mark> · the
                editor below holds the final text
              </div>
            )}
            {refineError && <div className="review-summary error">{refineError}</div>}
          </div>
        )}

        {/* Refined Text Editor */}
        <div className="text-section">
          <div className="section-header">
            <span className="section-label">Refined Command / Message</span>
            {transcribedText && (
              <button className="header-action-btn" onClick={handleClear} title="Clear text">
                <Trash2 size={11} />
                Clear
              </button>
            )}
          </div>
          <textarea
            value={transcribedText}
            onChange={(e) => setTranscribedText(e.target.value)}
            placeholder="Refined command will appear here. You can edit before sending..."
            className="text-editor"
            spellCheck={false}
          />
        </div>

        {/* Actions */}
        <div className="actions">
          <button
            className="action-btn copy-btn"
            onClick={handleCopy}
            disabled={!transcribedText || isRecording || isProcessing}
          >
            <Copy size={16} />
            <span>Copy</span>
          </button>
          <button
            className="action-btn send-btn"
            onClick={handleSendDirectly}
            disabled={!transcribedText || isRecording || isProcessing}
          >
            <Send size={16} />
            <span>Send to Terminal</span>
          </button>
        </div>
        {sendNotice && <div className="send-notice">{sendNotice}</div>}
      </div>
    </div>
  );
}

export default App;
