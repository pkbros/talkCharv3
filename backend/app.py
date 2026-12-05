"""Unified FastAPI & WebSocket transport for TalkChar v4 AI Interviewer."""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import TypeAdapter, ValidationError

from config import DEBUG_LOG_DIR, ENABLE_DEBUG_LOGS
from llm_service import evaluate_interview, parse_resume_pdf, stream_interview_turn
from schemas import Difficulty, InterviewStartResponse, ScorecardResponse, Stage
from session_store import session_store
from tts_service import synthesize_sentence

app = FastAPI(title="TalkChar v4 AI Interviewer")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

executor = ThreadPoolExecutor(max_workers=4)
_difficulty_adapter = TypeAdapter(Difficulty)
_QUEUE_SENTINEL = object()


class _ProducerError:
    """Wrapper to propagate exceptions from the LLM producer task to the TTS consumer."""

    def __init__(self, exc: BaseException) -> None:
        self.exc = exc


def _stage_value(stage: Stage | str) -> str:
    """Return string stage value for Enum or plain string stages."""
    return stage.value if hasattr(stage, "value") else str(stage)


def _sanitize_for_log(payload: dict[str, Any]) -> dict[str, Any]:
    """Summarize large base64 audio payloads before writing debug JSONL logs."""
    if "audio_base64" not in payload:
        return payload
    copy = dict(payload)
    b64 = copy.get("audio_base64")
    if isinstance(b64, str):
        copy["audio_base64"] = f"<omitted:{len(b64)} chars>"
    return copy


def _append_jsonl(filepath: str, data: dict[str, Any]) -> None:
    """Append a timestamped JSON record to a session JSONL file."""
    os.makedirs(os.path.dirname(filepath) or ".", exist_ok=True)
    entry = {"timestamp": datetime.now(timezone.utc).isoformat(), **data}
    with open(filepath, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False) + "\n")


async def _log_event(log_file: str, kind: str, data: dict[str, Any]) -> None:
    """Write a structured session event to JSONL without blocking the event loop."""
    if not ENABLE_DEBUG_LOGS:
        return
    loop = asyncio.get_running_loop()
    record = {"dir": kind, "data": _sanitize_for_log(data)}
    await loop.run_in_executor(executor, _append_jsonl, log_file, record)


def _validate_pdf_upload(resume: UploadFile, pdf_bytes: bytes) -> None:
    """Validate that the uploaded file is a non-empty PDF."""
    if not pdf_bytes:
        raise HTTPException(status_code=400, detail="Uploaded resume PDF is empty.")

    filename = (resume.filename or "").strip().lower()
    content_type = (resume.content_type or "").strip().lower()
    has_pdf_meta = filename.endswith(".pdf") or "pdf" in content_type
    has_pdf_header = pdf_bytes.lstrip().startswith(b"%PDF")

    if not (has_pdf_meta and has_pdf_header):
        raise HTTPException(
            status_code=400,
            detail="Invalid resume file. Please upload a valid non-empty PDF.",
        )


@app.get("/api/health")
async def health_check() -> dict[str, str]:
    """Return service health status."""
    return {"status": "ok"}


@app.post("/api/interview/start", response_model=InterviewStartResponse)
async def start_interview(
    resume: UploadFile = File(...),
    role: str = Form(...),
    difficulty: str = Form("standard"),
) -> InterviewStartResponse:
    """Parse candidate resume PDF, create an interview session, and return metadata."""
    clean_role = role.strip()
    if not clean_role:
        raise HTTPException(status_code=400, detail="Role must be a non-empty string.")

    clean_difficulty = difficulty.strip()
    try:
        validated_difficulty = _difficulty_adapter.validate_python(clean_difficulty)
    except ValidationError as exc:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid difficulty '{difficulty}'. "
                "Must be one of: standard, strict, bar_raiser."
            ),
        ) from exc

    pdf_bytes = await resume.read()
    _validate_pdf_upload(resume, pdf_bytes)

    try:
        blueprint = await parse_resume_pdf(pdf_bytes, clean_role, validated_difficulty)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to parse resume via Vertex AI: {exc}",
        ) from exc

    session = session_store.create_session(clean_role, validated_difficulty, blueprint)
    return InterviewStartResponse(
        session_id=session.session_id,
        candidate_name=session.candidate_name,
        blueprint_summary=blueprint.summary,
        opening_stage=session.stage,
        tech_stack=blueprint.tech_stack,
    )


@app.post("/api/interview/{session_id}/evaluate", response_model=ScorecardResponse)
async def evaluate_interview_session(session_id: str) -> ScorecardResponse:
    """Evaluate a completed or in-progress interview session and persist its scorecard."""
    session = session_store.get_session(session_id)
    if session is None:
        raise HTTPException(
            status_code=404,
            detail=f"Interview session '{session_id}' not found.",
        )

    try:
        scorecard = await evaluate_interview(session)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to evaluate interview via Vertex AI: {exc}",
        ) from exc

    session_store.set_scorecard(session_id, scorecard)
    return scorecard


@app.websocket("/ws/interview/{session_id}")
async def interview_websocket(websocket: WebSocket, session_id: str) -> None:
    """Real-time bidirectional interview WebSocket supporting barge-in interruption."""
    session = session_store.get_session(session_id)
    if session is None:
        await websocket.accept()
        await websocket.send_text(
            json.dumps(
                {
                    "type": "error",
                    "message": f"Interview session '{session_id}' not found.",
                }
            )
        )
        await websocket.close(code=4404, reason="Session not found")
        return

    await websocket.accept()
    log_file = os.path.join(DEBUG_LOG_DIR, f"interview_{session_id}.jsonl")
    active_turn_task: asyncio.Task[None] | None = None
    active_turn_id: str | None = None

    async def _send_ws(payload: dict[str, Any]) -> None:
        await websocket.send_text(json.dumps(payload))
        await _log_event(log_file, "out", payload)

    async def _cancel_active_turn() -> None:
        nonlocal active_turn_task
        if active_turn_task is not None and not active_turn_task.done():
            active_turn_task.cancel()
            try:
                await active_turn_task
            except asyncio.CancelledError:
                pass
        active_turn_task = None

    async def _run_turn(
        turn_id: str,
        is_greeting: bool,
        user_text: str | None,
        silence_nudge_level: int | None = None,
        tentative: bool = False,
    ) -> None:
        turn_start = time.perf_counter()
        spoken_sentences: list[str] = []
        llm_first_sentence_ms: float | None = None
        tts_first_audio_ms: float | None = None
        total_ttfa_ms: float | None = None
        sent_speaking = False
        committed = not tentative
        current_task = asyncio.current_task()
        loop = asyncio.get_running_loop()
        sentence_queue: asyncio.Queue[dict[str, Any] | object] = asyncio.Queue(maxsize=4)
        producer_task: asyncio.Task[None] | None = None

        async def _produce_sentences() -> None:
            nonlocal llm_first_sentence_ms
            try:
                async for sentence_data in stream_interview_turn(
                    session,
                    user_message=user_text,
                    is_greeting=is_greeting,
                    silence_nudge_level=silence_nudge_level,
                    tentative=tentative,
                ):
                    if llm_first_sentence_ms is None:
                        llm_first_sentence_ms = round(
                            (time.perf_counter() - turn_start) * 1000, 2
                        )
                    await sentence_queue.put(sentence_data)
            except asyncio.CancelledError:
                raise
            except BaseException as exc:
                await sentence_queue.put(_ProducerError(exc))
            else:
                await sentence_queue.put(_QUEUE_SENTINEL)

        try:
            if not tentative:
                await _send_ws(
                    {
                        "type": "state",
                        "state": "thinking",
                        "stage": _stage_value(session.stage),
                    }
                )

            producer_task = asyncio.create_task(_produce_sentences())

            while True:
                item = await sentence_queue.get()
                if item is _QUEUE_SENTINEL:
                    if tentative and not committed:
                        await _log_event(
                            log_file,
                            "metric",
                            {
                                "event": "turn_hold",
                                "turn_id": turn_id,
                                "stage": _stage_value(session.stage),
                                "reason": "empty_tentative_stream",
                            },
                        )
                        await _send_ws(
                            {
                                "type": "turn_hold",
                                "turn_id": turn_id,
                                "emotion": "neutral",
                                "pose": "nod_lean",
                            }
                        )
                        return
                    break
                if isinstance(item, _ProducerError):
                    raise item.exc

                sentence_data = item  # type: ignore[assignment]
                is_hold = sentence_data.get("action") == "hold"

                if tentative and not committed and is_hold:
                    if producer_task is not None and not producer_task.done():
                        producer_task.cancel()
                        try:
                            await producer_task
                        except asyncio.CancelledError:
                            pass
                    await _log_event(
                        log_file,
                        "metric",
                        {
                            "event": "turn_hold",
                            "turn_id": turn_id,
                            "stage": _stage_value(session.stage),
                        },
                    )
                    await _send_ws(
                        {
                            "type": "turn_hold",
                            "turn_id": turn_id,
                            "emotion": sentence_data.get("emotion", "neutral"),
                            "pose": sentence_data.get("pose", "nod_lean"),
                        }
                    )
                    return

                if is_hold:
                    continue

                if tentative and not committed:
                    committed = True
                    session_store.record_user_turn(session_id, user_text or "")
                    await _send_ws(
                        {
                            "type": "turn_committed",
                            "turn_id": turn_id,
                            "text": user_text or "",
                        }
                    )
                    await _send_ws(
                        {
                            "type": "state",
                            "state": "thinking",
                            "stage": _stage_value(session.stage),
                        }
                    )

                if current_task is not None and current_task.cancelling():
                    raise asyncio.CancelledError

                tts_start = time.perf_counter()
                payload = await loop.run_in_executor(
                    executor, synthesize_sentence, sentence_data
                )
                tts_done = time.perf_counter()

                if current_task is not None and current_task.cancelling():
                    raise asyncio.CancelledError

                if not sent_speaking:
                    tts_first_audio_ms = round((tts_done - tts_start) * 1000, 2)
                    total_ttfa_ms = round((tts_done - turn_start) * 1000, 2)
                    sent_speaking = True
                    await _send_ws(
                        {
                            "type": "state",
                            "state": "speaking",
                            "stage": _stage_value(session.stage),
                        }
                    )

                sentence_frame = {
                    "type": "sentence",
                    "turn_id": turn_id,
                    "text": payload["text"],
                    "emotion": payload["emotion"],
                    "pose": payload["pose"],
                    "audio_base64": payload["audio_base64"],
                    "sample_rate": payload["sample_rate"],
                    "phonemes": payload["phonemes"],
                }
                await _send_ws(sentence_frame)
                if payload["text"]:
                    spoken_sentences.append(payload["text"])

            spoken = " ".join(s.strip() for s in spoken_sentences if s.strip())
            session_store.record_assistant_turn(session_id, spoken, interrupted=False)

            await _log_event(
                log_file,
                "metric",
                {
                    "event": "turn_metrics",
                    "turn_id": turn_id,
                    "is_greeting": is_greeting,
                    "llm_first_sentence_ms": llm_first_sentence_ms,
                    "tts_first_audio_ms": tts_first_audio_ms,
                    "total_ttfa_ms": total_ttfa_ms,
                    "sentences_count": len(spoken_sentences),
                    "stage": _stage_value(session.stage),
                    "silence_nudge_level": silence_nudge_level,
                },
            )
            await _send_ws(
                {
                    "type": "turn_done",
                    "turn_id": turn_id,
                    "stage": _stage_value(session.stage),
                }
            )
            await _send_ws(
                {
                    "type": "state",
                    "state": "listening",
                    "stage": _stage_value(session.stage),
                }
            )
        except asyncio.CancelledError:
            spoken = " ".join(s.strip() for s in spoken_sentences if s.strip())
            if spoken:
                session_store.record_assistant_turn(session_id, spoken, interrupted=True)
            raise
        except WebSocketDisconnect:
            spoken = " ".join(s.strip() for s in spoken_sentences if s.strip())
            if spoken:
                session_store.record_assistant_turn(session_id, spoken, interrupted=True)
        except Exception as exc:
            await _log_event(
                log_file,
                "error",
                {"turn_id": turn_id, "message": str(exc)},
            )
            try:
                await _send_ws({"type": "error", "message": str(exc)})
                await _send_ws(
                    {
                        "type": "state",
                        "state": "listening",
                        "stage": _stage_value(session.stage),
                    }
                )
            except Exception:
                pass
        finally:
            if producer_task is not None and not producer_task.done():
                producer_task.cancel()
            if producer_task is not None:
                try:
                    await producer_task
                except asyncio.CancelledError:
                    pass

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await _send_ws({"type": "error", "message": "Invalid JSON message."})
                continue

            if not isinstance(msg, dict):
                await _send_ws(
                    {"type": "error", "message": "WebSocket message must be a JSON object."}
                )
                continue

            await _log_event(log_file, "in", msg)
            msg_type = msg.get("type")

            if msg_type == "start_greeting":
                await _cancel_active_turn()
                active_turn_id = uuid.uuid4().hex[:12]
                active_turn_task = asyncio.create_task(
                    _run_turn(active_turn_id, is_greeting=True, user_text=None)
                )

            elif msg_type == "user_answer":
                raw_text = msg.get("text")
                clean_text = raw_text.strip() if isinstance(raw_text, str) else ""
                if not clean_text:
                    await _send_ws(
                        {"type": "error", "message": "user_answer text must be non-empty."}
                    )
                    continue

                tentative = bool(msg.get("tentative", False))
                await _cancel_active_turn()
                if not tentative:
                    session_store.record_user_turn(session_id, clean_text)
                active_turn_id = uuid.uuid4().hex[:12]
                active_turn_task = asyncio.create_task(
                    _run_turn(
                        active_turn_id,
                        is_greeting=False,
                        user_text=clean_text,
                        tentative=tentative,
                    )
                )

            elif msg_type == "interrupt":
                interrupted_turn_id = active_turn_id
                was_active = active_turn_task is not None and not active_turn_task.done()
                await _cancel_active_turn()
                active_turn_id = None
                await _log_event(
                    log_file,
                    "metric",
                    {
                        "event": "interrupt",
                        "turn_id": interrupted_turn_id,
                        "was_active": was_active,
                        "stage": _stage_value(session.stage),
                    },
                )
                await _send_ws(
                    {
                        "type": "state",
                        "state": "listening",
                        "stage": _stage_value(session.stage),
                    }
                )

            elif msg_type == "silence_nudge":
                level = msg.get("level")
                if type(level) is not int or level not in (1, 2):
                    await _send_ws(
                        {
                            "type": "error",
                            "message": "silence_nudge level must be 1 or 2.",
                        }
                    )
                    continue

                await _cancel_active_turn()
                nudge_text: str | None = None
                if level == 2:
                    nudge_text = "[Candidate did not respond within the allotted time]"
                    session_store.record_user_turn(session_id, nudge_text)

                active_turn_id = uuid.uuid4().hex[:12]
                active_turn_task = asyncio.create_task(
                    _run_turn(
                        active_turn_id,
                        is_greeting=False,
                        user_text=nudge_text,
                        silence_nudge_level=level,
                    )
                )

            else:
                await _send_ws(
                    {
                        "type": "error",
                        "message": f"Unsupported message type: {msg_type!r}",
                    }
                )
    except WebSocketDisconnect:
        pass
    finally:
        await _cancel_active_turn()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="0.0.0.0", port=8000, reload=True)
