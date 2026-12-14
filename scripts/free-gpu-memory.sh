#!/usr/bin/env bash
# Free unified memory held by the Linux page cache (GB10: CUDA can't reliably evict it,
# so after big file copies/moves new CUDA contexts such as whisper-cli can fail with OOM).
set -uo pipefail
avail() { awk '/MemFree/ {printf "%.1f GB", $2/1048576}' /proc/meminfo; }
echo "▶ Free memory before: $(avail) (page cache: $(awk '/^Cached/ {printf "%.1f GB", $2/1048576}' /proc/meminfo))"
echo "▶ Dropping page cache (needs sudo)..."
sync && echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null || { echo "❌ Could not drop caches."; exit 1; }
echo "▶ Free memory after:  $(avail)"
W="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)/whisper_stt"
echo "▶ Testing whisper-cli (CUDA)..."
if "$W/build-cuda/bin/whisper-cli" -m "$W/models/ggml-large-v3-turbo.bin" -f "$W/samples/jfk.wav" -np > /dev/null 2>&1; then
    echo "✅ whisper-cli on CUDA works."
else
    echo "❌ whisper-cli on CUDA still fails: unload an Ollama model ('ollama stop qwen3.6') or lower vLLM memory."
fi
