"""Cartesia TTS service for TalkChar v4 AI Interviewer.

Synthesizes one interviewer sentence at a time via Cartesia SSE with
phoneme timestamps (pcm_f32le, 44100 Hz) for real-time lip sync.
"""

from __future__ import annotations

import base64
import time
from typing import Any

import httpx
from cartesia import APIConnectionError, APITimeoutError, Cartesia, CartesiaError

from config import (
    CARTESIA_API_KEY,
    CARTESIA_LANGUAGE,
    CARTESIA_MODEL,
    CARTESIA_VOICE_ID,
)

if not CARTESIA_API_KEY or not str(CARTESIA_API_KEY).strip():
    raise ValueError("CARTESIA_API_KEY is missing! Add it to your backend/.env file.")

if not CARTESIA_VOICE_ID or not str(CARTESIA_VOICE_ID).strip():
    raise ValueError("CARTESIA_VOICE_ID is missing! Configure it in backend/.env or config.py.")

if not CARTESIA_MODEL or not str(CARTESIA_MODEL).strip():
    raise ValueError("CARTESIA_MODEL is missing! Configure it in backend/.env or config.py.")

AUDIO_FORMAT: dict[str, Any] = {
    "container": "raw",
    "encoding": "pcm_f32le",
    "sample_rate": 44100,
}

# Maps the 6 interviewer emotions to Cartesia SSML emotion tags + speed ratios.
CARTESIA_EMOTION_MAP: dict[str, tuple[str, float]] = {
    "neutral": ("neutral", 1.0),
    "warm": ("content", 1.02),
    "skeptical": ("contemplative", 0.94),
    "thinking": ("contemplative", 0.90),
    "impressed": ("excited", 1.06),
    "serious": ("neutral", 0.95),
}

DEFAULT_CARTESIA_EMOTION: tuple[str, float] = ("neutral", 1.0)
CARTESIA_TIMEOUT_SECONDS = 15.0
MAX_SYNTHESIS_ATTEMPTS = 2
_TRANSIENT_TTS_ERRORS = (
    APIConnectionError,
    APITimeoutError,
    httpx.TransportError,
    TimeoutError,
    ConnectionError,
)

cartesia_client = Cartesia(
    api_key=CARTESIA_API_KEY,
    timeout=CARTESIA_TIMEOUT_SECONDS,
)


def _build_transcript(text: str, emotion: str) -> str:
    """Prepend Cartesia emotion and speed SSML tags to plain sentence text."""
    cartesia_emotion, speed_ratio = CARTESIA_EMOTION_MAP.get(
        emotion, DEFAULT_CARTESIA_EMOTION
    )
    ssml_prefix = f'<emotion value="{cartesia_emotion}"/><speed ratio="{speed_ratio}"/>'
    return ssml_prefix + text


def _synthesize_once(
    text: str,
    emotion: str,
    pose: str,
    transcript: str,
) -> dict[str, Any]:
    """Execute one Cartesia SSE TTS request and assemble PCM audio + phonemes."""
    stream = cartesia_client.tts.generate_sse(
        model_id=CARTESIA_MODEL,
        transcript=transcript,
        voice={"mode": "id", "id": CARTESIA_VOICE_ID},
        output_format=AUDIO_FORMAT,
        language=CARTESIA_LANGUAGE,
        add_phoneme_timestamps=True,
    )

    audio_chunks: list[bytes] = []
    phoneme_list: list[dict[str, Any]] = []

    for event in stream:
        if event.type == "phoneme_timestamps":
            pt = event.phoneme_timestamps
            if pt and pt.phonemes:
                for phoneme, start, end in zip(pt.phonemes, pt.start, pt.end):
                    phoneme_list.append(
                        {
                            "phoneme": phoneme,
                            "start": start,
                            "end": end,
                        }
                    )
        elif event.type == "chunk":
            if event.audio:
                audio_chunks.append(event.audio)
        elif event.type == "done":
            break
        elif event.type == "error":
            raise RuntimeError(f"Cartesia TTS stream error: {event.error}")

    full_audio_bytes = b"".join(audio_chunks)
    if not full_audio_bytes:
        raise RuntimeError("Cartesia TTS stream returned no audio chunks.")

    audio_base64 = base64.b64encode(full_audio_bytes).decode("utf-8")

    return {
        "text": text,
        "emotion": emotion,
        "pose": pose,
        "audio_base64": audio_base64,
        "sample_rate": 44100,
        "phonemes": phoneme_list,
    }


def synthesize_sentence(sentence_data: dict[str, Any]) -> dict[str, Any]:
    """Synthesize one interviewer sentence into raw PCM audio + phoneme timings.

    Retries once on transient timeout/connection errors and fails fast with a
    clear RuntimeError if synthesis still fails.

    Args:
        sentence_data: Dict containing ``text``, ``emotion``, and ``pose``.

    Returns:
        Dict with ``text``, ``emotion``, ``pose``, ``audio_base64``,
        ``sample_rate``, and ``phonemes`` (list of ``{phoneme, start, end}``).
    """
    text = str(sentence_data.get("text", "")).strip()
    if not text:
        raise ValueError("Cannot synthesize empty sentence text.")

    emotion = str(sentence_data.get("emotion", "neutral"))
    pose = str(sentence_data.get("pose", "idle"))
    transcript = _build_transcript(text, emotion)

    last_exc: Exception | None = None
    for attempt in range(1, MAX_SYNTHESIS_ATTEMPTS + 1):
        try:
            return _synthesize_once(text, emotion, pose, transcript)
        except _TRANSIENT_TTS_ERRORS as exc:
            last_exc = exc
            if attempt < MAX_SYNTHESIS_ATTEMPTS:
                time.sleep(0.15)
                continue
            raise RuntimeError(
                f"Cartesia TTS request failed after {MAX_SYNTHESIS_ATTEMPTS} attempts: {exc}"
            ) from exc
        except CartesiaError as exc:
            raise RuntimeError(f"Cartesia TTS API error: {exc}") from exc

    raise RuntimeError(f"Cartesia TTS request failed: {last_exc}")
