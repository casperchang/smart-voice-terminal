#!/usr/bin/env bash
# Start Smart Voice Terminal (voice key-in helper).
# Tip: ln -s "$PWD/scripts/smart-voice.sh" ~/smart-voice.sh  to start it from anywhere.
#   scripts/smart-voice.sh            start the app (rebuilds first if the source changed)
#   scripts/smart-voice.sh --rebuild  force a fresh release build, then start
#   scripts/smart-voice.sh --stop     quit a running instance
set -uo pipefail

# Project root = parent of this script's real location (works through a symlink, e.g. ~/smart-voice.sh)
PROJECT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
BIN="$PROJECT/src-tauri/target/release/tauri-app"
LOG="$HOME/.cache/smart-voice-terminal.log"
OLLAMA_URL="http://127.0.0.1:11434"

say()  { printf '▶ %s\n' "$*"; }
ok()   { printf '✅ %s\n' "$*"; }
warn() { printf '⚠️  %s\n' "$*"; }
fail() { printf '❌ %s\n' "$*"; exit 1; }

running_pid() { pgrep -f -x "$BIN" | head -1; }

# --- stop ---------------------------------------------------------------
if [[ "${1:-}" == "--stop" ]]; then
    pid=$(running_pid)
    if [[ -z "$pid" ]]; then ok "Smart Voice Terminal is not running."; exit 0; fi
    kill "$pid" && ok "Stopped Smart Voice Terminal (pid $pid)." || fail "Could not stop pid $pid."
    exit 0
fi

[[ -d "$PROJECT" ]] || fail "Project not found: $PROJECT"

# --- already running? ---------------------------------------------------
pid=$(running_pid)
if [[ -n "$pid" ]]; then
    ok "Smart Voice Terminal is already running (pid $pid). Use '$0 --stop' to quit it."
    exit 0
fi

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
        "$PROJECT/src-tauri/capabilities" "$PROJECT/package.json" \
        -newer "$BIN" -type f 2>/dev/null | head -1)
    if [[ -n "$changed" ]]; then
        say "Source changed since last build (${changed#$PROJECT/})."
        needs_build=1
    fi
fi

if (( needs_build )); then
    say "Building release version (first time takes a few minutes)..."
    ( cd "$PROJECT" && npm run tauri build -- --no-bundle ) > "$LOG.build" 2>&1 \
        || { tail -20 "$LOG.build"; fail "Build failed. Full log: $LOG.build"; }
    ok "Build finished."
fi

# --- dependencies (warn only; the app still starts) ---------------------
if curl -s -m 2 "$OLLAMA_URL/api/tags" > /dev/null; then
    ok "Ollama is running."
else
    warn "Ollama is not reachable at $OLLAMA_URL: LLM correction will fail until it runs (e.g. 'sudo systemctl start ollama')."
fi
command -v arecord > /dev/null || warn "'arecord' not found: voice recording won't work (install alsa-utils)."
[[ -x "$PROJECT/whisper_stt/build-cuda/bin/whisper-cli" || -x "$PROJECT/whisper_stt/build/bin/whisper-cli" ]] \
    || warn "whisper-cli not built: speech recognition won't work."

# --- launch (detached, survives closing this terminal) ------------------
mkdir -p "$(dirname "$LOG")"
say "Starting Smart Voice Terminal..."
setsid "$BIN" > "$LOG" 2>&1 < /dev/null &
disown

sleep 2
pid=$(running_pid)
if [[ -n "$pid" ]]; then
    ok "Smart Voice Terminal started (pid $pid). Log: $LOG"
else
    tail -20 "$LOG"
    fail "App exited right after starting. Log: $LOG"
fi
