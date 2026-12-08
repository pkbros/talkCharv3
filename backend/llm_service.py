"""Vertex AI (google-genai) LLM service for resume parsing, live JSONL streaming, and evaluation."""

from __future__ import annotations

import asyncio
import io
import json
import re
from collections.abc import AsyncIterator
from typing import Any

from google.genai import types

try:
    from .config import get_genai_client, get_settings, resolve_llm_provider
    from .interview_prompts import (
        build_evaluation_prompt,
        build_interview_system_prompt,
        build_resume_extraction_prompt,
    )
    from .schemas import (
        DIFFICULTIES,
        EMOTIONS,
        POSES,
        ResumeBlueprint,
        ScorecardResponse,
    )
    from .session_store import InterviewSession
except ImportError:
    from config import get_genai_client, get_settings, resolve_llm_provider
    from interview_prompts import (
        build_evaluation_prompt,
        build_interview_system_prompt,
        build_resume_extraction_prompt,
    )
    from schemas import (
        DIFFICULTIES,
        EMOTIONS,
        POSES,
        ResumeBlueprint,
        ScorecardResponse,
    )
    from session_store import InterviewSession

_MISSING_COMMA_RE = re.compile(r'"\s+"(text|emotion|pose)"')
_CLIENT_CACHE: dict[tuple[str, str, str, str], Any] = {}
_GROQ_CLIENT_CACHE: dict[str, Any] = {}
_ORIGINAL_GET_GENAI_CLIENT = get_genai_client


def _get_client(provider: str | None = None) -> Any:
    """Reuse a warm google-genai client per provider/credentials while honoring test mocks."""
    if get_genai_client is not _ORIGINAL_GET_GENAI_CLIENT:
        return get_genai_client()
    settings = get_settings()
    resolved = provider or resolve_llm_provider(settings)
    key = (
        resolved,
        settings.GOOGLE_CLOUD_PROJECT,
        settings.GOOGLE_CLOUD_LOCATION,
        settings.GEMINI_API_KEY,
    )
    client = _CLIENT_CACHE.get(key)
    if client is None:
        client = get_genai_client()
        _CLIENT_CACHE[key] = client
    return client


def _get_groq_client(api_key: str) -> Any:
    """Reuse a warm AsyncGroq client per API key."""
    client = _GROQ_CLIENT_CACHE.get(api_key)
    if client is None:
        from groq import AsyncGroq

        client = AsyncGroq(api_key=api_key)
        _GROQ_CLIENT_CACHE[api_key] = client
    return client


def _extract_pdf_text(raw_bytes: bytes) -> str:
    """Extract plain text from PDF bytes using pypdf for non-multimodal providers."""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(raw_bytes))
    pages = [(page.extract_text() or "").strip() for page in reader.pages]
    text = "\n\n".join(p for p in pages if p)
    if not text:
        raise ValueError(
            "Could not extract readable text from the uploaded PDF for Groq fallback."
        )
    return text


def _build_groq_messages(
    system_prompt: str,
    contents: list[types.Content],
) -> list[dict[str, str]]:
    """Convert Gemini Content history into OpenAI/Groq chat message dicts."""
    messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
    for item in contents:
        role = "assistant" if item.role == "model" else "user"
        text = " ".join(
            getattr(part, "text", "") or "" for part in (item.parts or [])
        ).strip()
        if text:
            messages.append({"role": role, "content": text})
    return messages


def _extract_chunk_text(chunk: Any) -> str:
    """Extract non-thought text deltas from a streaming GenerateContentResponse chunk."""
    candidates = getattr(chunk, "candidates", None) or []
    parts_text: list[str] = []
    for candidate in candidates:
        content = getattr(candidate, "content", None)
        parts = getattr(content, "parts", None) or []
        for part in parts:
            if getattr(part, "thought", False):
                continue
            text = getattr(part, "text", None)
            if text:
                parts_text.append(text)
    if parts_text:
        return "".join(parts_text)
    text = getattr(chunk, "text", None)
    return text or ""


def _repair_json_line(raw: str) -> str | None:
    """Strip markdown fences/noise and repair minor JSON formatting glitches."""
    line = raw.strip()
    if not line:
        return None
    if line.startswith("```"):
        return None
    if line.startswith(("- ", "* ")) and "{" in line:
        line = line[2:].strip()
    if line.endswith("},"):
        line = line[:-1].strip()
    if not line.startswith("{"):
        brace_idx = line.find("{")
        if brace_idx == -1:
            return None
        line = line[brace_idx:]
    line = _MISSING_COMMA_RE.sub(r'", "\1"', line)
    return line


def _validate_sentence_payload(data: Any) -> dict[str, str] | None:
    """Validate and normalize a parsed JSONL line into {text, emotion, pose} (or hold action)."""
    if not isinstance(data, dict):
        return None

    raw_emotion = data.get("emotion")
    emotion = raw_emotion if raw_emotion in EMOTIONS else "neutral"

    raw_pose = data.get("pose")
    pose = raw_pose if raw_pose in POSES else "idle"

    if data.get("action") == "hold":
        return {
            "action": "hold",
            "text": "",
            "emotion": emotion,
            "pose": pose,
        }

    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return None

    return {
        "text": text.strip(),
        "emotion": emotion,
        "pose": pose,
    }


def _parse_jsonl_line(raw: str) -> dict[str, str] | None:
    """Parse and validate a single raw line from the JSONL stream."""
    repaired = _repair_json_line(raw)
    if repaired is None:
        return None
    try:
        parsed = json.loads(repaired)
    except json.JSONDecodeError:
        return None
    return _validate_sentence_payload(parsed)


def _append_turn(
    contents: list[types.Content],
    gemini_role: str,
    text: str,
) -> None:
    """Append a turn to Gemini contents, merging consecutive turns of the same role."""
    cleaned = text.strip()
    if not cleaned:
        return
    if contents and contents[-1].role == gemini_role:
        contents[-1].parts.append(types.Part.from_text(text=cleaned))
        return
    contents.append(
        types.Content(
            role=gemini_role,
            parts=[types.Part.from_text(text=cleaned)],
        )
    )


def _build_turn_contents(
    session: InterviewSession,
    user_message: str | None,
    is_greeting: bool,
    silence_nudge_level: int | None = None,
) -> list[types.Content]:
    """Build valid alternating Gemini Content history for the current turn."""
    contents: list[types.Content] = []
    for item in session.history:
        role = "model" if item.get("role") == "assistant" else "user"
        _append_turn(contents, role, str(item.get("content", "")))

    if contents and contents[0].role != "user":
        contents.insert(
            0,
            types.Content(
                role="user",
                parts=[types.Part.from_text(text="Start the interview.")],
            ),
        )

    if is_greeting:
        greeting_trigger = (
            f"Begin the interview now. Greet {session.candidate_name} for the "
            f"{session.role} role and ask your opening question."
        )
        _append_turn(contents, "user", greeting_trigger)
        return contents

    if silence_nudge_level == 1:
        nudge_trigger = (
            f"[System note: {session.candidate_name} has been silent for ~22 seconds. "
            f"Emit exactly 1 brief, natural check-in sentence calibrated to "
            f"'{session.difficulty}' difficulty encouraging them to think out loud or "
            f"ask for clarification. Do not ask a brand-new topic question.]"
        )
        _append_turn(contents, "user", nudge_trigger)
        return contents

    cleaned_message = (user_message or "").strip()
    if not cleaned_message:
        raise ValueError("user_message must be non-empty when is_greeting is False.")

    last_history = session.history[-1] if session.history else None
    already_recorded = (
        last_history is not None
        and last_history.get("role") == "user"
        and str(last_history.get("content", "")).strip() == cleaned_message
    )
    if not already_recorded:
        _append_turn(contents, "user", cleaned_message)

    if silence_nudge_level == 2:
        _append_turn(
            contents,
            "user",
            (
                "[System note: Candidate still has not responded after ~44 seconds. "
                "Concisely acknowledge moving on and ask the next interview question.]"
            ),
        )

    return contents


async def parse_resume_pdf(
    pdf_bytes: bytes,
    role: str,
    difficulty: str,
) -> ResumeBlueprint:
    """Extract a structured ResumeBlueprint from raw PDF bytes using Vertex AI."""
    if not isinstance(pdf_bytes, (bytes, bytearray)) or not bytes(pdf_bytes):
        raise ValueError("Resume PDF bytes must not be empty.")
    raw_bytes = bytes(pdf_bytes)
    if not raw_bytes.startswith(b"%PDF"):
        raise ValueError("Invalid resume file: expected PDF bytes starting with %PDF.")

    cleaned_role = role.strip()
    if not cleaned_role:
        raise ValueError("Target role must not be empty.")
    if difficulty not in DIFFICULTIES:
        raise ValueError(
            f"Invalid difficulty {difficulty!r}; expected one of {DIFFICULTIES}."
        )

    settings = get_settings()
    provider = resolve_llm_provider(settings)
    prompt = build_resume_extraction_prompt(cleaned_role, difficulty)

    if provider == "groq":
        resume_text = _extract_pdf_text(raw_bytes)
        groq_client = _get_groq_client(settings.GROQ_API_KEY)
        schema_json = json.dumps(ResumeBlueprint.model_json_schema())
        resp = await groq_client.chat.completions.create(
            model=settings.GROQ_EVAL_MODEL,
            messages=[
                {
                    "role": "system",
                    "content": (
                        f"{prompt}\n\nReturn ONLY valid JSON matching this schema:\n{schema_json}"
                    ),
                },
                {"role": "user", "content": f"Resume text:\n\n{resume_text}"},
            ],
            response_format={"type": "json_object"},
            temperature=0.2,
        )
        content = resp.choices[0].message.content if resp.choices else None
        if not content:
            raise RuntimeError("Groq returned an empty response while parsing resume PDF.")
        return ResumeBlueprint.model_validate_json(content)

    client = _get_client(provider)
    eval_model = (
        settings.VERTEX_EVAL_MODEL
        if provider == "vertex"
        else settings.GEMINI_EVAL_MODEL
    )

    response = await client.aio.models.generate_content(
        model=eval_model,
        contents=[
            types.Part.from_bytes(data=raw_bytes, mime_type="application/pdf"),
            prompt,
        ],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=ResumeBlueprint,
            temperature=0.2,
        ),
    )

    if isinstance(response.parsed, ResumeBlueprint):
        return response.parsed
    if response.text:
        return ResumeBlueprint.model_validate_json(response.text)
    raise RuntimeError(f"{provider} returned an empty response while parsing resume PDF.")


_TENTATIVE_SUFFIX = (
    "\n\nThe candidate paused briefly. Judge from the conversation history whether "
    "their latest message is cut off mid-sentence or mid-thought. If it is clearly "
    "incomplete, output ONLY this single JSONL line and nothing else: "
    '{"action":"hold","text":"","emotion":"neutral","pose":"nod_lean"}. '
    "If it is a complete answer (even a brief one like 'Yes, Redis' or 'I don't know'), "
    "respond normally with spoken JSONL lines and NO action key."
)


async def stream_interview_turn(
    session: InterviewSession,
    user_message: str | None = None,
    is_greeting: bool = False,
    silence_nudge_level: int | None = None,
    tentative: bool = False,
) -> AsyncIterator[dict[str, str]]:
    """Stream validated {text, emotion, pose} sentence dicts for one interview turn."""
    settings = get_settings()
    provider = resolve_llm_provider(settings)
    system_prompt = build_interview_system_prompt(session)
    if tentative:
        system_prompt += _TENTATIVE_SUFFIX
    contents = _build_turn_contents(
        session,
        user_message,
        is_greeting,
        silence_nudge_level=silence_nudge_level,
    )

    if provider == "groq":
        groq_client = _get_groq_client(settings.GROQ_API_KEY)
        stream = await groq_client.chat.completions.create(
            model=settings.GROQ_INTERVIEW_MODEL,
            messages=_build_groq_messages(system_prompt, contents),
            stream=True,
            temperature=0.7,
            max_tokens=512,
        )
        buffer = ""
        try:
            async for chunk in stream:
                delta = (
                    chunk.choices[0].delta.content
                    if chunk.choices and chunk.choices[0].delta
                    else None
                )
                if not delta:
                    continue
                buffer += delta
                if "\n" not in buffer:
                    continue
                lines = buffer.split("\n")
                buffer = lines.pop()
                for line in lines:
                    validated = _parse_jsonl_line(line)
                    if validated is not None:
                        yield validated
            if buffer.strip():
                validated = _parse_jsonl_line(buffer)
                if validated is not None:
                    yield validated
        except asyncio.CancelledError:
            close_fn = getattr(stream, "close", None)
            if callable(close_fn):
                await close_fn()
            raise
        return

    client = _get_client(provider)
    interview_model = (
        settings.VERTEX_INTERVIEW_MODEL
        if provider == "vertex"
        else settings.GEMINI_INTERVIEW_MODEL
    )

    stream = await client.aio.models.generate_content_stream(
        model=interview_model,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=system_prompt,
            thinking_config=types.ThinkingConfig(thinking_budget=0),
            temperature=0.7,
            max_output_tokens=512,
        ),
    )

    buffer = ""
    try:
        async for chunk in stream:
            delta = _extract_chunk_text(chunk)
            if not delta:
                continue

            buffer += delta
            if "\n" not in buffer:
                continue

            lines = buffer.split("\n")
            buffer = lines.pop()

            for line in lines:
                validated = _parse_jsonl_line(line)
                if validated is not None:
                    yield validated

        if buffer.strip():
            validated = _parse_jsonl_line(buffer)
            if validated is not None:
                yield validated
    except asyncio.CancelledError:
        aclose = getattr(stream, "aclose", None)
        if callable(aclose):
            await aclose()
        raise


async def evaluate_interview(session: InterviewSession) -> ScorecardResponse:
    """Evaluate a completed interview session into a structured ScorecardResponse."""
    settings = get_settings()
    provider = resolve_llm_provider(settings)
    prompt = build_evaluation_prompt(session)

    if provider == "groq":
        groq_client = _get_groq_client(settings.GROQ_API_KEY)
        schema_json = json.dumps(ScorecardResponse.model_json_schema())
        resp = await groq_client.chat.completions.create(
            model=settings.GROQ_EVAL_MODEL,
            messages=[
                {
                    "role": "system",
                    "content": (
                        f"Return ONLY valid JSON matching this schema:\n{schema_json}"
                    ),
                },
                {"role": "user", "content": prompt},
            ],
            response_format={"type": "json_object"},
            temperature=0.2,
        )
        content = resp.choices[0].message.content if resp.choices else None
        if not content:
            raise RuntimeError("Groq returned an empty response during interview evaluation.")
        return ScorecardResponse.model_validate_json(content)

    client = _get_client(provider)
    eval_model = (
        settings.VERTEX_EVAL_MODEL
        if provider == "vertex"
        else settings.GEMINI_EVAL_MODEL
    )

    response = await client.aio.models.generate_content(
        model=eval_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=ScorecardResponse,
            temperature=0.2,
        ),
    )

    if isinstance(response.parsed, ScorecardResponse):
        return response.parsed
    if response.text:
        return ScorecardResponse.model_validate_json(response.text)
    raise RuntimeError(f"{provider} returned an empty response during interview evaluation.")
