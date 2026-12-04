"""Configuration and Vertex AI client factory for TalkCharV3."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv
from google import genai

_BACKEND_DIR = Path(__file__).resolve().parent
load_dotenv(_BACKEND_DIR / ".env")
load_dotenv()


def _parse_bool(value: str | None, default: bool = True) -> bool:
    """Parse an environment boolean string cleanly."""
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes")


@dataclass(frozen=True)
class Settings:
    """Runtime configuration loaded from environment variables."""

    GOOGLE_CLOUD_PROJECT: str
    GOOGLE_CLOUD_LOCATION: str
    VERTEX_INTERVIEW_MODEL: str
    VERTEX_EVAL_MODEL: str
    CARTESIA_API_KEY: str
    CARTESIA_VOICE_ID: str
    CARTESIA_MODEL: str
    CARTESIA_LANGUAGE: str
    ENABLE_DEBUG_LOGS: bool
    DEBUG_LOG_DIR: str


def get_settings() -> Settings:
    """Read current environment variables into an immutable Settings object."""
    return Settings(
        GOOGLE_CLOUD_PROJECT=(
            os.getenv("GOOGLE_CLOUD_PROJECT")
            or os.getenv("VERTEX_PROJECT")
            or ""
        ).strip(),
        GOOGLE_CLOUD_LOCATION=(
            os.getenv("GOOGLE_CLOUD_LOCATION")
            or os.getenv("VERTEX_LOCATION")
            or "global"
        ).strip(),
        VERTEX_INTERVIEW_MODEL=os.getenv(
            "VERTEX_INTERVIEW_MODEL", "gemini-3.5-flash-lite"
        ).strip(),
        VERTEX_EVAL_MODEL=os.getenv(
            "VERTEX_EVAL_MODEL", "gemini-3.8-flash"
        ).strip(),
        CARTESIA_API_KEY=os.getenv("CARTESIA_API_KEY", "").strip(),
        CARTESIA_VOICE_ID=os.getenv(
            "CARTESIA_VOICE_ID", "6ccbfb76-1fc6-48f7-b71d-91ac6298247b"
        ).strip(),
        CARTESIA_MODEL=os.getenv("CARTESIA_MODEL", "sonic-3").strip(),
        CARTESIA_LANGUAGE=os.getenv("CARTESIA_LANGUAGE", "en").strip(),
        ENABLE_DEBUG_LOGS=_parse_bool(os.getenv("ENABLE_DEBUG_LOGS"), default=True),
        DEBUG_LOG_DIR=os.getenv("DEBUG_LOG_DIR", "debug_logs").strip() or "debug_logs",
    )


_initial = get_settings()
GOOGLE_CLOUD_PROJECT: str = _initial.GOOGLE_CLOUD_PROJECT
GOOGLE_CLOUD_LOCATION: str = _initial.GOOGLE_CLOUD_LOCATION
VERTEX_INTERVIEW_MODEL: str = _initial.VERTEX_INTERVIEW_MODEL
VERTEX_EVAL_MODEL: str = _initial.VERTEX_EVAL_MODEL
CARTESIA_API_KEY: str = _initial.CARTESIA_API_KEY
CARTESIA_VOICE_ID: str = _initial.CARTESIA_VOICE_ID
CARTESIA_MODEL: str = _initial.CARTESIA_MODEL
CARTESIA_LANGUAGE: str = _initial.CARTESIA_LANGUAGE
ENABLE_DEBUG_LOGS: bool = _initial.ENABLE_DEBUG_LOGS
DEBUG_LOG_DIR: str = _initial.DEBUG_LOG_DIR


def get_genai_client() -> genai.Client:
    """Create a Vertex AI google-genai client, failing fast if unconfigured."""
    settings = get_settings()
    if not settings.GOOGLE_CLOUD_PROJECT:
        raise RuntimeError(
            "GOOGLE_CLOUD_PROJECT is not set. Add GOOGLE_CLOUD_PROJECT=<your-gcp-project-id> "
            "to backend/.env (or export it in your environment) and ensure Application Default "
            "Credentials are configured."
        )
    return genai.Client(
        vertexai=True,
        project=settings.GOOGLE_CLOUD_PROJECT,
        location=settings.GOOGLE_CLOUD_LOCATION,
    )
