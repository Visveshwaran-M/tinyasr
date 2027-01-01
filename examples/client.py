"""Python client for the tinyasr server.

    pip install requests "websockets>=13"
    set TINYASR_URL (e.g. https://asr.yourdomain.com) and TINYASR_API_KEY
    optional: TINYASR_TERMS, comma-separated names and technical terms to recognize
    python client.py audio.wav [language]     # WAV: 16 kHz, mono, 16-bit PCM
"""
import asyncio
import base64
import json
import os
import sys
import wave

import requests
from websockets.asyncio.client import connect

BASE_URL = os.environ.get("TINYASR_URL", "http://localhost:3000").rstrip("/")
API_KEY = os.environ["TINYASR_API_KEY"]
CHUNK_SAMPLES = 1600  # 100 ms at 16 kHz
TERMS = os.environ.get("TINYASR_TERMS", "")  # e.g. "Kubernetes, Tirunelveli": favoured while decoding


def encode(value: str) -> str:
    return base64.urlsafe_b64encode(value.encode()).decode().rstrip("=")


def transcribe_file(path: str, lang: str = "en") -> dict:
    """POST /v1/transcribe: send a whole file, get {text, words, processingMs}."""
    with open(path, "rb") as audio:
        response = requests.post(
            f"{BASE_URL}/v1/transcribe",
            params={"lang": lang},
            headers={"Authorization": f"Bearer {API_KEY}", **({"X-Context": encode(TERMS)} if TERMS else {})},
            data=audio,
            timeout=300,
        )
    response.raise_for_status()
    return response.json()


def to_text(words: list[dict]) -> str:
    text = ""
    for i, word in enumerate(words):
        text += (" " if i and not word.get("join") and not word["text"][:1].isspace() else "") + word["text"]
    return text


async def stream_file(path: str, lang: str = "en") -> str:
    """WS /v1/stream: send audio at real-time pace, as a microphone would, and print text as it arrives."""
    protocols = ["tinyasr", f"key.{encode(API_KEY)}"] + ([f"ctx.{encode(TERMS)}"] if TERMS else [])
    url = f"{BASE_URL.replace('http', 'ws', 1)}/v1/stream?lang={lang}"

    with wave.open(path, "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (16000, 1, 2):
            raise ValueError("WAV must be 16 kHz, mono, 16-bit PCM")

        async with connect(url, subprotocols=protocols) as ws:
            ready = json.loads(await ws.recv())
            if ready["type"] != "ready":
                raise RuntimeError(ready.get("error", "server not ready"))

            async def send() -> None:
                while chunk := wav.readframes(CHUNK_SAMPLES):
                    await ws.send(chunk)
                    await asyncio.sleep(0.1)
                await ws.send('{"type":"stop"}')

            sender = asyncio.create_task(send())
            words: list[dict] = []
            try:
                async for message in ws:
                    data = json.loads(message)
                    if data["type"] == "error":
                        raise RuntimeError(data["error"])
                    for event in data.get("events", []):
                        if event["type"] == "commit":
                            words += event["words"]
                        elif event["type"] == "replace":
                            words = event["words"]
                        elif event["type"] == "partial":
                            print("partial:", to_text(words + event["open"] + event["tail"]))
                    if data["type"] == "done":
                        return to_text(words)
                raise RuntimeError(f"connection closed early: {ws.close_code} {ws.close_reason}")
            finally:
                sender.cancel()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    wav_path, language = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "en"
    print("REST:", transcribe_file(wav_path, language)["text"])
    print("STREAM:", asyncio.run(stream_file(wav_path, language)))
