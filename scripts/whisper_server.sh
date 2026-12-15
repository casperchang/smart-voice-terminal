#!/usr/bin/env bash
# Keep the Whisper model loaded (about 2 GB), so a recording is transcribed without reloading it.
# Started by the app, shared by all its instances; exits by itself when no instance is left.
#   whisper_server.sh <whisper dir> <model file> <port> <app binary>
set -uo pipefail
DIR="$1"; MODEL="$2"; PORT="$3"; APP="$4"
# One server only: windows opened together would each load a model, since the port is free
# until loading ends and whisper-server lets several processes share a port
exec 9> "${XDG_RUNTIME_DIR:-/tmp}/smart-voice-whisper-$PORT.lock"
flock -n 9 || exit 0
# Search settings of whisper-cli, so the text is the same as with the CLI fallback
"$DIR/build-cuda/bin/whisper-server" -m "$MODEL" --host 127.0.0.1 --port "$PORT" -bs 5 -bo 5 &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null; exit 0' TERM INT
while kill -0 "$SERVER" 2>/dev/null && pgrep -f -x "$APP" > /dev/null; do sleep 10; done
kill "$SERVER" 2>/dev/null
