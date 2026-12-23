#!/usr/bin/env bash
# Start Smart Voice Terminal (voice key-in helper).
# Tip: ln -s "$PWD/scripts/smart-voice.sh" ~/smart-voice.sh  to start it from anywhere.
#   scripts/smart-voice.sh            start an instance (rebuilds first if the source changed);
#                                     run it again for more instances (they share Ollama/whisper)
#   scripts/smart-voice.sh --rebuild  force a fresh release build, then start
#   scripts/smart-voice.sh --list     show running instances
#   scripts/smart-voice.sh --stop     quit all running instances
set -uo pipefail

# Project root = parent of this script's real location (works through a symlink, e.g. ~/smart-voice.sh)
PROJECT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
BIN="$PROJECT/src-tauri/target/release/tauri-app"
LOG_DIR="$HOME/.cache/smart-voice-terminal"   # one log per instance: <pid>.log
BUILD_LOG="$LOG_DIR/build.log"
OLLAMA_URL="http://127.0.0.1:11434"

say()  { printf '▶ %s\n' "$*"; }
ok()   { printf '✅ %s\n' "$*"; }
warn() { printf '⚠️  %s\n' "$*"; }
fail() { printf '❌ %s\n' "$*"; exit 1; }

running_pids() { pgrep -f -x "$BIN" | tr '\n' ' ' | sed 's/ $//'; }

# --- list / stop --------------------------------------------------------
if [[ "${1:-}" == "--list" ]]; then
    pids=$(running_pids)
    if [[ -z "$pids" ]]; then ok "Smart Voice Terminal is not running."; else ok "Running instances (pid): $pids"; fi
    exit 0
fi
if [[ "${1:-}" == "--stop" ]]; then
    # The shared read-aloud TTS server (started on demand; also exits by itself after 2 h idle)
    pkill -f "scripts/tts_server.py" && ok "Stopped the read-aloud TTS server."
    pids=$(running_pids)
    if [[ -z "$pids" ]]; then ok "Smart Voice Terminal is not running."; exit 0; fi
    # shellcheck disable=SC2086
    kill $pids && ok "Stopped Smart Voice Terminal (pid $pids)." || fail "Could not stop pid(s) $pids."
    exit 0
fi

[[ -d "$PROJECT" ]] || fail "Project not found: $PROJECT"
mkdir -p "$LOG_DIR"
# Prune instance logs older than a week
find "$LOG_DIR" -name '[0-9]*.log' -mtime +7 -delete 2>/dev/null

# --- build if needed ----------------------------------------------------
needs_build=0
if [[ "${1:-}" == "--rebuild" ]]; then
    needs_build=1
elif [[ ! -x "$BIN" ]]; then
    say "No release build yet."
    needs_build=1
else
    changed=$(find "$PROJECT/src" "$PROJECT/src-tauri/src" "$PROJECT/index.html" \
        "$PROJECT/src-tauri/tauri.conf.json" "$PROJECT/src-tauri/Cargo.toml" \
        "$PROJECT/src-tauri/capabilities" "$PROJECT/package.json" "$PROJECT/.env.local" \
        -newer "$BIN" -type f 2>/dev/null | head -1)
    if [[ -n "$changed" ]]; then
        say "Source changed since last build (${changed#$PROJECT/})."
        needs_build=1
    fi
fi

if (( needs_build )); then
    [[ -n "$(running_pids)" ]] && warn "Instances already running keep the old version until restarted."
    say "Building release version (first time takes a few minutes)..."
    ( cd "$PROJECT" && npm run tauri build -- --no-bundle ) > "$BUILD_LOG" 2>&1 \
        || { tail -20 "$BUILD_LOG"; fail "Build failed. Full log: $BUILD_LOG"; }
    ok "Build finished."
fi

# --- dependencies (warn only; the app still starts) ---------------------
# The app itself picks the LLM server (src/backends.ts); this only reports the two on this machine
VLLM_URL="http://127.0.0.1:8000"
if curl -s -m 2 "$VLLM_URL/v1/models" | grep -q '"id"'; then
    ok "vLLM is running: used for LLM correction."
elif curl -s -m 2 "$OLLAMA_URL/api/tags" > /dev/null; then
    say "vLLM is not running ('docker start em-vllm'); using Ollama, which is slower."
else
    warn "Neither vLLM nor Ollama is reachable: LLM correction will fail (try 'docker start em-vllm' or 'sudo systemctl start ollama')."
fi
command -v curl > /dev/null || warn "'curl' not found: speech recognition falls back to the slower whisper-cli."
command -v arecord > /dev/null || warn "'arecord' not found: voice recording won't work (install alsa-utils)."
WHISPER_DIR="${SMART_VOICE_WHISPER_DIR:-$PROJECT/whisper_stt}"
[[ -x "$WHISPER_DIR/build-cuda/bin/whisper-cli" || -x "$WHISPER_DIR/build/bin/whisper-cli" ]] \
    || warn "whisper-cli not built: speech recognition won't work."

# --- launch (detached, survives closing this terminal) ------------------
others=$(running_pids)
say "Starting Smart Voice Terminal${others:+ (another instance; already running: $others)}..."
tmp_log=$(mktemp "$LOG_DIR/starting.XXXXXX")
setsid "$BIN" > "$tmp_log" 2>&1 < /dev/null &
pid=$!
disown
# Rename the log after the pid (the app keeps writing to it through its open file)
LOG="$LOG_DIR/$pid.log"
mv "$tmp_log" "$LOG"

sleep 2
if kill -0 "$pid" 2>/dev/null; then
    ok "Smart Voice Terminal started (pid $pid). Log: $LOG"
    ok "Running instances: $(running_pids)"
else
    tail -20 "$LOG"
    fail "App exited right after starting. Log: $LOG"
fi
