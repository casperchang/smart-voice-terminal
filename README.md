# Smart Voice Terminal

A desktop terminal with a voice key-in panel, built for talking to AI coding agents
(Claude Code, Gemini CLI, …) and the shell. You speak and the panel transcribes it
locally with whisper.cpp. A local LLM (via Ollama) then fixes misheard commands,
file names and punctuation, using what's on your terminal screen as context. You
review the result and insert it at the prompt.

Everything runs on your machine: no cloud speech or LLM APIs.

```
 ┌──────────────────────────────┬──────────────────────┐
 │                              │ Voice Agent          │
 │   Terminal (xterm.js + PTY)  │ Model / Speech       │
 │                              │ [ Start Voice Input ]│
 │   $ claude                   │ Terminal context     │
 │   > _                        │ Heard → corrected    │
 │                              │ Refined text (edit)  │
 │                              │ [Copy] [Send to Term]│
 └──────────────────────────────┴──────────────────────┘
```

## Features

- **Push-to-talk:** hold **F12** to talk and release to transcribe. A quick tap toggles recording on and off. The record button works too.
- **Local speech recognition:** [whisper.cpp](https://github.com/ggml-org/whisper.cpp) with `large-v3-turbo`, on the GPU through CUDA when available. An 11 s clip takes ~1.5 s on an NVIDIA GB10.
- **Context-aware correction:** recent terminal output is sent to Whisper (as a vocabulary hint) and to the LLM, so `get status` becomes `git status` and `app dot tsx` becomes `App.tsx`.
- **Minimal-edit refinement:** the LLM only fixes recognition errors. Correct text passes through unchanged, and it never rephrases or answers.
- **Chinese / mixed-language friendly:** Whisper's pauses become `，`/`。`, the LLM re-punctuates (`？`, `、`), and English words inside Chinese get proper spacing. Traditional or Simplified output is selectable.
- **"My terms":** your own names (e.g. `Antigravity, Claude Code`) are passed to both Whisper and the LLM so they come out spelled right.
- **Review before sending:** a *heard → corrected* view (~~removed~~ / highlighted) shows exactly what the LLM changed. **Use raw** reverts to the plain transcript.
- **Send to Terminal inserts text without pressing Enter.** Dictate several pieces, then press Enter yourself. Multi-line text uses bracketed paste, so nothing runs early, and control characters are stripped.
- **Read Aloud panel (left, toggle with the book icon on the far left):** paste a long agent reply (middle-click or Ctrl+V; selecting text in the terminal copies it) and press **Speak**. It is read with local [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (`af_heart` by default, the EchoMentor voice; Chinese sentences use a `zf_` voice) and the sentence being spoken is highlighted in yellow. Click a sentence to read from there; Space pauses, Esc stops. The TTS server (`scripts/tts_server.py`) starts on first use, is shared by all instances, and exits after 2 h idle. It needs a Python with `kokoro_onnx` (default `~/proj_English_EchoMentor/.venv/bin/python`, override with `SMART_VOICE_TTS_PYTHON`) and the model in `~/models/kokoro/`.
- **Terminal conveniences:** select to copy (system clipboard), middle-click to paste, and Ctrl+Shift+C / Ctrl+Shift+V.

## Requirements

Developed and tested on Ubuntu (X11), aarch64, NVIDIA GB10 with CUDA 13. It should
work on any Linux desktop; macOS and Windows are not supported (it uses `arecord` and `bash`).

| Component | Purpose |
|---|---|
| [Rust](https://rustup.rs/) (stable) and Node.js ≥ 20 | Build the Tauri 2 app |
| [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux) (`libwebkit2gtk-4.1-dev`, …) | Webview |
| `alsa-utils` (`arecord`) | Microphone recording |
| CMake + a C++ compiler (optional: CUDA toolkit) | Build whisper.cpp |
| [Ollama](https://ollama.com/) | Local LLM for refinement |

## Setup

```bash
# 1. Clone, including the whisper.cpp submodule
git clone --recursive https://github.com/casperchang/smart-voice-terminal.git
cd smart-voice-terminal
npm install

# 2. Build whisper.cpp: GPU (CUDA) build...
cmake -S whisper_stt -B whisper_stt/build-cuda -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release
cmake --build whisper_stt/build-cuda -j --target whisper-cli
#    ...or a CPU-only build
# cmake -S whisper_stt -B whisper_stt/build -DCMAKE_BUILD_TYPE=Release
# cmake --build whisper_stt/build -j --target whisper-cli

# 3. Download the speech model (~1.6 GB)
bash whisper_stt/models/download-ggml-model.sh large-v3-turbo

# 4. Pull an LLM for refinement
ollama pull qwen3.6        # recommended: best corrections, ~0.7 s
# ollama pull qwen2.5:7b   # lighter and faster, but fixes fewer errors

# 5. Build and start (the first build takes a few minutes)
scripts/smart-voice.sh
```

The app uses the first whisper build and model it finds: `build-cuda` before
`build`, and `ggml-large-v3-turbo.bin` before `ggml-base.bin`. The sidebar shows
which ones are active, e.g. `large-v3-turbo · CUDA`.

## Usage

```bash
scripts/smart-voice.sh            # start an instance (rebuilds automatically if the source changed)
scripts/smart-voice.sh --list     # show running instances
scripts/smart-voice.sh --stop     # quit all instances
scripts/smart-voice.sh --rebuild  # force a fresh build

# optional: start it from anywhere with ~/smart-voice.sh
ln -s "$PWD/scripts/smart-voice.sh" ~/smart-voice.sh
```

Run it again to open another window. Each instance has its own terminal and
recording, and they all share Ollama and the whisper model files (and the sidebar
settings). F12 only records in the focused window.

1. Work in the terminal on the left as usual, e.g. run `claude`.
2. Hold **F12** and speak, then release.
3. Check the *Heard → corrected* box and edit the text in the editor if needed.
4. Click **Send to Terminal** to insert it at the prompt. Repeat to add more, then press **Enter**.

Sidebar settings (remembered between sessions):

- **Run on:** which server runs the LLM. Every start tries vLLM on this machine, then Ollama on this machine; this choice is not remembered. The RTX 5080 is used only when you pick it. If a server fails, that draft is refined on the next one.
- **Speech:** which model turns speech into text: Whisper (default) or, on a GPU build, [Breeze-ASR-25](https://huggingface.co/MediaTek-Research/Breeze-ASR-25) (Taiwanese Mandarin mixed with English). Breeze appears only if `whisper_stt/models/ggml-breeze-asr-25-q5_0.bin` exists: convert the official weights with `whisper_stt/models/convert-h5-to-ggml.py`, then `whisper-quantize` to `q5_0`.
- **Model:** which model refines the text (remembered per server). vLLM models show the name of the model it really loaded, not its alias (`local-brain`).
- **Speech:** Auto-detect, English, Chinese (Traditional/Simplified), Japanese or Korean. A fixed language avoids mis-detection on short clips.
- **LLM correction:** turn it off to use the raw transcript (faster).
- **My terms:** comma-separated names you often say.

## How it works

```
mic ─► arecord (16 kHz WAV) ─► whisper-cli ─► segments ─► formatter ─► Ollama LLM ─► review ─► PTY
                                   ▲                        (，。 +              ▲
          terminal text + My terms ┘ (vocabulary prompt)     CJK spacing)        └ terminal context + My terms
```

| Path | What's there |
|---|---|
| `src/App.tsx` | UI, terminal (xterm.js), recording flow, push-to-talk |
| `src/backends.ts` | Servers that can run the LLM, reachability check |
| `src/refine.ts` | LLM prompt, Ollama call, word/character diff |
| `src/transcript.ts` | Joins Whisper segments; Chinese punctuation and spacing |
| `src-tauri/src/lib.rs` | PTY (bash), recording, whisper-cli invocation |
| `scripts/whisper_server.sh` | Keeps a speech model loaded while the app is open, one server per model (Whisper: port 8722, Breeze: port 8723; about 2 GB each) |
| `scripts/smart-voice.sh` | Build-if-needed launcher |
| `whisper_stt/` | whisper.cpp (git submodule) |

## Configuration

| What | Where |
|---|---|
| Push-to-talk key | `PTT_KEY` in `src/App.tsx` (default `F12`) |
| whisper.cpp location | env `SMART_VOICE_WHISPER_DIR` (default `./whisper_stt`) |
| LLM servers (URLs, order, preferred models, timeouts) | `src/backends.ts` |
| Address of an optional second machine | `VITE_RTX5080_URL` in `.env.local` (see `.env.example`) |

## Development

```bash
npm run tauri dev    # hot-reloading dev build
```

## Troubleshooting

- **Blank window, `KMS: DRM_IOCTL_MODE_CREATE_DUMB failed`:** a WebKitGTK and NVIDIA issue. The app sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` itself. If it's still blank, try `WEBKIT_DISABLE_COMPOSITING_MODE=1`.
- **"LLM Offline":** start vLLM (`docker start em-vllm`) or Ollama (`systemctl start ollama` or `ollama serve`), then click the refresh button next to the model list.
- **Correction is slow the first time:** this happens with Ollama only, while it loads the model (it starts when you begin recording). vLLM always has its model loaded.
- **Speech recognition takes over 1 s per clip:** the app is using `whisper-cli` because `whisper-server` is not running. See `~/.cache/smart-voice-terminal/whisper-server-<model>.log`.
- **"(No speech detected)":** check the microphone with `arecord -d 3 test.wav && aplay test.wav`.
- **Logs:** `~/.cache/smart-voice-terminal/<pid>.log` per instance, `build.log` for builds.

## License

[MIT](LICENSE). whisper.cpp is included as a submodule under its own MIT license.
