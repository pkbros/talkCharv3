"""Configuration and Vertex AI client factory for TalkCharV3."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from google import genai

LLMProvider = Literal["vertex", "gemini_api", "groq"]
_VALID_PROVIDERS = ("auto", "vertex", "gemini_api", "groq")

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

    LLM_PROVIDER: str
    GOOGLE_CLOUD_PROJECT: str
    GOOGLE_CLOUD_LOCATION: str
    VERTEX_INTERVIEW_MODEL: str
    VERTEX_EVAL_MODEL: str
    GEMINI_API_KEY: str
    GEMINI_INTERVIEW_MODEL: str
    GEMINI_EVAL_MODEL: str
    GROQ_API_KEY: str
    GROQ_INTERVIEW_MODEL: str
    GROQ_EVAL_MODEL: str
    CARTESIA_API_KEY: str
    CARTESIA_VOICE_ID: str
    CARTESIA_MODEL: str
    CARTESIA_LANGUAGE: str
    ENABLE_DEBUG_LOGS: bool
    DEBUG_LOG_DIR: str


def get_settings() -> Settings:
    """Read current environment variables into an immutable Settings object."""
    return Settings(
        LLM_PROVIDER=os.getenv("LLM_PROVIDER", "auto").strip().lower() or "auto",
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
        GEMINI_API_KEY=os.getenv("GEMINI_API_KEY", "").strip(),
        GEMINI_INTERVIEW_MODEL=os.getenv(
            "GEMINI_INTERVIEW_MODEL", "gemini-2.5-flash-lite"
        ).strip(),
        GEMINI_EVAL_MODEL=os.getenv(
            "GEMINI_EVAL_MODEL", "gemini-2.5-flash"
        ).strip(),
        GROQ_API_KEY=os.getenv("GROQ_API_KEY", "").strip(),
        GROQ_INTERVIEW_MODEL=os.getenv(
            "GROQ_INTERVIEW_MODEL", "llama-3.3-70b-versatile"
        ).strip(),
        GROQ_EVAL_MODEL=os.getenv(
            "GROQ_EVAL_MODEL", "llama-3.3-70b-versatile"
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


def resolve_llm_provider(settings: Settings | None = None) -> LLMProvider:
    """Resolve active LLM provider from LLM_PROVIDER or available credentials."""
    cfg = settings or get_settings()
    mode = cfg.LLM_PROVIDER
    if mode not in _VALID_PROVIDERS:
        raise RuntimeError(
            f"Invalid LLM_PROVIDER={mode!r}. Expected one of: {', '.join(_VALID_PROVIDERS)}."
        )

    if mode == "auto":
        if cfg.GOOGLE_CLOUD_PROJECT:
            return "vertex"
        if cfg.GEMINI_API_KEY:
            return "gemini_api"
        if cfg.GROQ_API_KEY:
            return "groq"
        raise RuntimeError(
            "No LLM provider configured. Set one of:\n"
            "  1. GOOGLE_CLOUD_PROJECT=<gcp-project-id> (Vertex AI with ADC)\n"
            "  2. GEMINI_API_KEY=<key> (Gemini Developer API)\n"
            "  3. GROQ_API_KEY=<key> (Groq Llama fallback)"
        )

    if mode == "vertex" and not cfg.GOOGLE_CLOUD_PROJECT:
        raise RuntimeError(
            "LLM_PROVIDER=vertex requires GOOGLE_CLOUD_PROJECT in backend/.env."
        )
    if mode == "gemini_api" and not cfg.GEMINI_API_KEY:
        raise RuntimeError(
            "LLM_PROVIDER=gemini_api requires GEMINI_API_KEY in backend/.env."
        )
    if mode == "groq" and not cfg.GROQ_API_KEY:
        raise RuntimeError(
            "LLM_PROVIDER=groq requires GROQ_API_KEY in backend/.env."
        )
    return mode  # type: ignore[return-value]


def get_genai_client() -> genai.Client:
    """Create a google-genai client for Vertex AI or Gemini Developer API."""
    settings = get_settings()
    provider = resolve_llm_provider(settings)
    if provider == "vertex":
        return genai.Client(
            vertexai=True,
            project=settings.GOOGLE_CLOUD_PROJECT,
            location=settings.GOOGLE_CLOUD_LOCATION,
        )
    if provider == "gemini_api":
        return genai.Client(api_key=settings.GEMINI_API_KEY)
    raise RuntimeError(
        "get_genai_client() called while LLM_PROVIDER resolved to 'groq'."
    )
