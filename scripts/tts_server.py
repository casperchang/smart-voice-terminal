#!/usr/bin/env python3
"""Local Kokoro-82M TTS server for Smart Voice Terminal's read-aloud panel.

Runs with the EchoMentor venv (it already has kokoro_onnx) and the same model files,
so the voice matches EchoMentor's tutor (af_heart). One server is shared by every app
instance; the app starts it on demand and it exits by itself after a long idle period.

  GET  /health        -> {"ok": true, "voices": [...]}
  POST /tts           {"text", "voice", "speed", "lang"} -> audio/wav (24 kHz mono, 16-bit)

Listens on 127.0.0.1 only.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

MODEL_DIR = Path(os.environ.get("SMART_VOICE_KOKORO_DIR", Path.home() / "models" / "kokoro"))
MAX_TEXT = 2000           # one request is one sentence; refuse anything absurd
IDLE_EXIT_S = 2 * 3600    # free the ~300 MB model when nobody has used it for 2 h

_lock = threading.Lock()  # Kokoro's ONNX session is used by one request at a time
_last_used = time.monotonic()
_kokoro = None


def load_model():
    global _kokoro
    from kokoro_onnx import Kokoro

    model = MODEL_DIR / "kokoro-v1.0.onnx"
    voices = MODEL_DIR / "voices-v1.0.bin"
    for p in (model, voices):
        if not p.is_file():
            raise SystemExit(f"Kokoro file missing: {p}")
    _kokoro = Kokoro(str(model), str(voices))
    _kokoro.create("Hi.", voice="af_heart", speed=1.0, lang="en-us")  # warm up


def synthesize_wav(text: str, voice: str, speed: float, lang: str) -> bytes:
    with _lock:
        samples, sr = _kokoro.create(text, voice=voice, speed=speed, lang=lang)
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16).tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm)
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # keep the log quiet
        pass

    def _send(self, code: int, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # The Tauri webview fetches from another origin (tauri://localhost / dev server)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, obj):
        self._send(code, json.dumps(obj).encode(), "application/json")

    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {"ok": True, "voices": sorted(_kokoro.get_voices())})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        global _last_used
        if self.path != "/tts":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(length) or b"{}")
            text = str(req.get("text", "")).strip()
            voice = str(req.get("voice", "af_heart"))
            speed = min(2.0, max(0.5, float(req.get("speed", 1.0))))
            lang = str(req.get("lang", "en-us"))
        except (ValueError, json.JSONDecodeError) as e:
            return self._json(400, {"error": f"bad request: {e}"})
        if not text or len(text) > MAX_TEXT:
            return self._json(400, {"error": "text empty or too long"})
        if voice not in _kokoro.get_voices():
            return self._json(400, {"error": f"unknown voice {voice}"})
        _last_used = time.monotonic()
        try:
            wav = synthesize_wav(text, voice, speed, lang)
        except Exception as e:  # phonemizer can choke on odd input; report, don't crash
            return self._json(500, {"error": str(e)})
        _last_used = time.monotonic()
        self._send(200, wav, "audio/wav")


def idle_watchdog(server: ThreadingHTTPServer):
    while True:
        time.sleep(60)
        if time.monotonic() - _last_used > IDLE_EXIT_S:
            server.shutdown()
            return


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8721)
    args = ap.parse_args()

    # Bind before loading the model so a second copy fails fast instead of loading twice
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    load_model()
    threading.Thread(target=idle_watchdog, args=(server,), daemon=True).start()
    print(f"Kokoro TTS server ready on http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
