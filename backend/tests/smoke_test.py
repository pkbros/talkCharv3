"""Standalone end-to-end smoke test for TalkChar v4 (Vertex AI + Cartesia TTS).

Starts a live uvicorn server subprocess, exercises HTTP validation edge cases,
runs a multi-turn WebSocket interview with mid-turn barge-in interruption,
triggers post-interview scorecard evaluation, and inspects JSONL TTFA metrics.

Usage:
    backend\\.venv\\Scripts\\python.exe backend\\tests\\smoke_test.py
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import httpx
import websockets

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from schemas import EMOTIONS, POSES, STAGES, ScorecardResponse, SentenceChunk  # noqa: E402

TEST_HOST = "127.0.0.1"
TEST_PORT = int(os.getenv("SMOKE_TEST_PORT", "8011"))
BASE_URL = f"http://{TEST_HOST}:{TEST_PORT}"
WS_BASE_URL = f"ws://{TEST_HOST}:{TEST_PORT}"


def build_resume_pdf_bytes() -> bytes:
    """Build a valid PDF 1.4 resume in memory with clean xref offsets."""
    lines = [
        "Aarav Mehta",
        "Senior Backend Engineer | Distributed Systems & Python",
        "Email: aarav.mehta@example.com | GitHub: github.com/aaravm",
        "",
        "EXPERIENCE",
        "Staff Backend Engineer, NimbusPay (2022 - 2026)",
        "- Re-architected payment ledger ingestion pipeline in Python, FastAPI, and Kafka,",
        "  reducing p99 settlement latency from 420ms to 95ms at 18,000 req/sec.",
        "- Designed idempotent Postgres outbox workers and Redis rate-limiters across",
        "  3 AWS regions with 99.99% availability.",
        "",
        "Backend Engineer, PulseGrid Telemetry (2019 - 2022)",
        "- Built high-throughput time-series ingestion service in Go and ClickHouse",
        "  handling 2.4M events/minute with zero data loss during broker failovers.",
        "- Cut cloud compute spend by 34% via batch compression and adaptive sampling.",
        "",
        "SKILLS",
        "Python, Go, FastAPI, PostgreSQL, Redis, Kafka, Kubernetes, Terraform, GCP",
    ]

    content_ops = ["BT", "/F1 11 Tf", "50 750 Td", "14 TL"]
    for idx, line in enumerate(lines):
        escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        if idx == 0:
            content_ops.append(f"({escaped}) Tj")
        else:
            content_ops.append(f"T* ({escaped}) Tj")
    content_ops.append("ET")
    stream_data = "\n".join(content_ops).encode("latin-1")

    objects = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n"
        ),
        (
            f"4 0 obj\n<< /Length {len(stream_data)} >>\nstream\n".encode("latin-1")
            + stream_data
            + b"\nendstream\nendobj\n"
        ),
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]

    buf = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = [0]
    for obj in objects:
        offsets.append(len(buf))
        buf.extend(obj)

    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(objects) + 1}\n".encode("latin-1"))
    buf.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        buf.extend(f"{offset:010d} 00000 n \n".encode("latin-1"))

    buf.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("latin-1")
    )
    return bytes(buf)


def wait_for_health(client: httpx.Client, timeout_s: float = 20.0) -> None:
    """Poll GET /api/health until HTTP 200 or timeout."""
    deadline = time.monotonic() + timeout_s
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            resp = client.get(f"{BASE_URL}/api/health")
            if resp.status_code == 200 and resp.json().get("status") == "ok":
                return
        except Exception as exc:  # noqa: BLE001
            last_err = exc
        time.sleep(0.25)
    raise RuntimeError(f"Server did not become healthy within {timeout_s}s: {last_err}")


def assert_all_poses_valid() -> None:
    """Verify all 9 expected poses exist in POSES and validate against SentenceChunk."""
    expected_poses = {
        "idle",
        "listening",
        "note_taking",
        "thinking",
        "explaining",
        "probing",
        "arms_crossed",
        "chin_rest",
        "nod_lean",
    }
    assert set(POSES) == expected_poses, f"Unexpected POSES set: {POSES}"
    assert len(POSES) == 9, f"Expected 9 poses, got {len(POSES)}"
    for pose in POSES:
        chunk = SentenceChunk.model_validate(
            {"text": "Let us dig into that metric.", "emotion": "neutral", "pose": pose}
        )
        assert chunk.pose == pose
    print(f"[SCHEMA] All {len(POSES)} poses validated against SentenceChunk")


def assert_sentence_frame(frame: dict[str, Any]) -> None:
    """Validate a WebSocket sentence frame against the frozen v4 contract."""
    assert frame.get("type") == "sentence"
    assert isinstance(frame.get("turn_id"), str) and frame["turn_id"], "Missing turn_id"
    assert isinstance(frame.get("text"), str) and frame["text"].strip(), "Empty sentence text"
    assert "character" not in frame, f"Unexpected 'character' key in sentence: {frame.keys()}"
    assert frame.get("emotion") in EMOTIONS, f"Invalid emotion: {frame.get('emotion')}"
    assert frame.get("pose") in POSES, f"Invalid pose: {frame.get('pose')}"
    assert frame.get("sample_rate") == 44100, f"Unexpected sample_rate: {frame.get('sample_rate')}"

    audio_b64 = frame.get("audio_base64")
    assert isinstance(audio_b64, str) and len(audio_b64) > 0, "Empty audio_base64"
    decoded = base64.b64decode(audio_b64)
    assert len(decoded) > 0 and len(decoded) % 4 == 0, "Invalid pcm_f32le audio byte length"

    phonemes = frame.get("phonemes")
    assert isinstance(phonemes, list) and len(phonemes) > 0, "Expected non-empty phonemes list"
    for ph in phonemes:
        assert isinstance(ph.get("phoneme"), str) and ph["phoneme"], f"Invalid phoneme entry: {ph}"
        assert isinstance(ph.get("start"), (int, float))
        assert isinstance(ph.get("end"), (int, float))


async def collect_full_turn(ws: websockets.ClientConnection) -> tuple[str, list[dict[str, Any]], str]:
    """Collect state/sentence/turn_done frames for a complete interviewer turn."""
    states_seen: list[str] = []
    sentences: list[dict[str, Any]] = []
    turn_id: str | None = None
    final_stage = "intro"

    while True:
        raw = await asyncio.wait_for(ws.recv(), timeout=30.0)
        msg = json.loads(raw)
        msg_type = msg.get("type")

        if msg_type == "error":
            raise AssertionError(f"WebSocket returned error frame: {msg}")
        elif msg_type == "state":
            states_seen.append(msg.get("state"))
            if msg.get("stage"):
                assert msg["stage"] in STAGES, f"Invalid stage: {msg['stage']}"
                final_stage = msg["stage"]
        elif msg_type == "sentence":
            assert_sentence_frame(msg)
            if turn_id is None:
                turn_id = msg["turn_id"]
            else:
                assert msg["turn_id"] == turn_id, "turn_id changed mid-turn"
            sentences.append(msg)
        elif msg_type == "turn_done":
            assert msg.get("turn_id") == turn_id, (
                f"turn_done turn_id {msg.get('turn_id')} != {turn_id}"
            )
            if msg.get("stage"):
                final_stage = msg["stage"]
            # Consume the trailing state: listening frame that immediately follows turn_done.
            trailing_raw = await asyncio.wait_for(ws.recv(), timeout=5.0)
            trailing = json.loads(trailing_raw)
            assert trailing.get("type") == "state" and trailing.get("state") == "listening", (
                f"Expected trailing state: listening, got {trailing}"
            )
            break

    assert "thinking" in states_seen and "speaking" in states_seen, (
        f"Expected thinking and speaking states, got {states_seen}"
    )
    assert len(sentences) >= 1, "Expected at least one sentence frame per turn"
    assert turn_id is not None
    return turn_id, sentences, final_stage


async def run_ws_interview(session_id: str) -> list[str]:
    """Run greeting, 4 user_answer turns, and 1 mid-turn barge-in interrupt over WS."""
    ws_url = f"{WS_BASE_URL}/ws/interview/{session_id}"
    stages_observed: list[str] = []

    async with websockets.connect(ws_url, max_size=16 * 1024 * 1024) as ws:
        # 1. Greeting turn
        await ws.send(json.dumps({"type": "start_greeting"}))
        _, greeting_sentences, stage = await collect_full_turn(ws)
        stages_observed.append(stage)
        print(
            f"[WS] Greeting OK: {len(greeting_sentences)} sentence(s), "
            f"stage={stage}, text='{greeting_sentences[0]['text']}'"
        )

        # 2. Four multi-turn user_answer exchanges
        candidate_answers = [
            (
                "Sure, at NimbusPay I owned the Python and FastAPI settlement ingestion "
                "service. We partitioned Kafka topics by merchant ID and moved idempotency "
                "checks into a batched Redis pipeline before Postgres writes, which cut p99 "
                "latency from 420ms down to 95ms at 18,000 requests per second."
            ),
            (
                "We measured p99 using OpenTelemetry histograms exported from the FastAPI "
                "workers and correlated them with Kafka consumer lag. The biggest bottleneck "
                "was serial Postgres row locks on hot merchant accounts, so we introduced "
                "sharded ledger buckets and async outbox flushing."
            ),
            (
                "During broker failovers in our ClickHouse pipeline at PulseGrid, we buffered "
                "batches in local disk-backed queues with sequence watermarks. Consumers "
                "deduplicated by event UUID and generation epoch so replays never double-counted."
            ),
            (
                "When we hit a cross-region Redis split-brain incident, I disabled active-active "
                "writes for rate limiting, pinned writes to the primary region with a strict "
                "circuit breaker, and later added automated fencing-token validation."
            ),
        ]

        for idx, answer in enumerate(candidate_answers, start=1):
            await ws.send(json.dumps({"type": "user_answer", "text": answer}))
            _, turn_sentences, stage = await collect_full_turn(ws)
            stages_observed.append(stage)
            print(
                f"[WS] Turn {idx} OK: {len(turn_sentences)} sentence(s), "
                f"stage={stage}, first='{turn_sentences[0]['text']}'"
            )

        assert "resume_probe" in stages_observed, (
            f"Expected stage 'resume_probe' in {stages_observed}"
        )
        assert "deep_dive" in stages_observed, (
            f"Expected stage advancement to 'deep_dive' in {stages_observed}"
        )

        # 2b. Two-stage silence_nudge (level 1 check-in -> level 2 move on)
        await ws.send(json.dumps({"type": "silence_nudge", "level": 1}))
        _, nudge1_sentences, nudge1_stage = await collect_full_turn(ws)
        assert len(nudge1_sentences) >= 1, "Expected silence_nudge level 1 sentence"
        print(
            f"[WS] Silence nudge level 1 OK: {len(nudge1_sentences)} sentence(s), "
            f"stage={nudge1_stage}, text='{nudge1_sentences[0]['text']}'"
        )

        await ws.send(json.dumps({"type": "silence_nudge", "level": 2}))
        _, nudge2_sentences, nudge2_stage = await collect_full_turn(ws)
        assert len(nudge2_sentences) >= 1, "Expected silence_nudge level 2 sentence"
        stages_observed.append(nudge2_stage)
        print(
            f"[WS] Silence nudge level 2 OK: {len(nudge2_sentences)} sentence(s), "
            f"stage={nudge2_stage}, text='{nudge2_sentences[0]['text']}'"
        )

        # 2c. Tentative user_answer: incomplete fragment -> turn_hold (or clean handling), complete -> turn_committed
        await ws.send(
            json.dumps(
                {
                    "type": "user_answer",
                    "text": "so basically I logged",
                    "tentative": True,
                }
            )
        )
        hold_or_done_msg = None
        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=30.0)
            msg = json.loads(raw)
            mtype = msg.get("type")
            assert mtype != "error", f"Unexpected error on tentative fragment: {msg}"
            if mtype == "turn_hold":
                assert msg.get("pose") in POSES
                assert msg.get("emotion") in EMOTIONS
                hold_or_done_msg = "turn_hold"
                break
            if mtype == "turn_done":
                trailing = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                assert trailing.get("type") == "state" and trailing.get("state") == "listening"
                hold_or_done_msg = "turn_done"
                break
        print(f"[WS] Tentative incomplete fragment OK ({hold_or_done_msg})")

        await ws.send(
            json.dumps(
                {
                    "type": "user_answer",
                    "text": "Yes, we used Redis sentinel with fencing tokens.",
                    "tentative": True,
                }
            )
        )
        saw_committed = False
        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=30.0)
            msg = json.loads(raw)
            mtype = msg.get("type")
            assert mtype != "error", f"Unexpected error on tentative complete answer: {msg}"
            if mtype == "turn_committed":
                assert msg.get("text") == "Yes, we used Redis sentinel with fencing tokens."
                saw_committed = True
            elif mtype == "sentence":
                assert_sentence_frame(msg)
            elif mtype == "turn_done":
                trailing = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                assert trailing.get("type") == "state" and trailing.get("state") == "listening"
                break
        assert saw_committed, "Expected turn_committed for complete tentative answer"
        print("[WS] Tentative complete answer OK (turn_committed + sentence + turn_done)")

        # 3. Mid-turn barge-in interrupt on an additional user_answer
        barge_in_answer = (
            "If we had to scale the ledger tenfold, I would separate read projections "
            "from the write path using CQRS, shard Postgres by tenant hash, and enforce "
            "backpressure at the API gateway using token buckets and adaptive shedders."
        )
        await ws.send(json.dumps({"type": "user_answer", "text": barge_in_answer}))

        cancelled_turn_id: str | None = None
        saw_listening_after_interrupt = False
        saw_turn_done_for_cancelled = False
        sent_interrupt = False

        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=30.0)
            msg = json.loads(raw)
            msg_type = msg.get("type")

            if msg_type == "error":
                raise AssertionError(f"Unexpected error during interrupt test: {msg}")
            elif msg_type == "sentence" and not sent_interrupt:
                assert_sentence_frame(msg)
                cancelled_turn_id = msg["turn_id"]
                await ws.send(json.dumps({"type": "interrupt"}))
                sent_interrupt = True
            elif msg_type == "turn_done":
                if msg.get("turn_id") == cancelled_turn_id:
                    saw_turn_done_for_cancelled = True
            elif msg_type == "state" and sent_interrupt and msg.get("state") == "listening":
                saw_listening_after_interrupt = True
                break

        # Drain briefly to ensure no delayed turn_done arrives for the cancelled turn.
        drain_deadline = time.monotonic() + 0.5
        while time.monotonic() < drain_deadline:
            remaining = max(0.05, drain_deadline - time.monotonic())
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
            except asyncio.TimeoutError:
                break
            msg = json.loads(raw)
            if msg.get("type") == "turn_done" and msg.get("turn_id") == cancelled_turn_id:
                saw_turn_done_for_cancelled = True

        assert sent_interrupt, "Never received first sentence to interrupt"
        assert saw_listening_after_interrupt, "Did not receive state: listening after interrupt"
        assert not saw_turn_done_for_cancelled, (
            f"Received forbidden turn_done for cancelled turn {cancelled_turn_id}"
        )
        print(f"[WS] Mid-turn barge-in interrupt OK (cancelled_turn_id={cancelled_turn_id})")

    return stages_observed


def run_http_edge_cases(client: httpx.Client, pdf_bytes: bytes) -> None:
    """Verify 400/404 validation edge cases on REST endpoints."""
    # Empty PDF -> 400
    r_empty = client.post(
        f"{BASE_URL}/api/interview/start",
        files={"resume": ("empty.pdf", b"", "application/pdf")},
        data={"role": "Backend Engineer", "difficulty": "standard"},
    )
    assert r_empty.status_code == 400, f"Expected 400 for empty PDF, got {r_empty.status_code}"

    # Non-PDF -> 400
    r_non_pdf = client.post(
        f"{BASE_URL}/api/interview/start",
        files={"resume": ("resume.txt", b"Plain text resume", "text/plain")},
        data={"role": "Backend Engineer", "difficulty": "standard"},
    )
    assert r_non_pdf.status_code == 400, f"Expected 400 for non-PDF, got {r_non_pdf.status_code}"

    # Invalid difficulty -> 400
    r_diff = client.post(
        f"{BASE_URL}/api/interview/start",
        files={"resume": ("resume.pdf", pdf_bytes, "application/pdf")},
        data={"role": "Backend Engineer", "difficulty": "impossible"},
    )
    assert r_diff.status_code == 400, f"Expected 400 for invalid difficulty, got {r_diff.status_code}"

    # Missing session /evaluate -> 404
    r_missing = client.post(f"{BASE_URL}/api/interview/nonexistent_session_xyz/evaluate")
    assert r_missing.status_code == 404, (
        f"Expected 404 for missing session, got {r_missing.status_code}"
    )
    print("[HTTP] Edge-case validation checks OK (400/400/400/404)")


def inspect_debug_log(session_id: str) -> list[dict[str, Any]]:
    """Read debug_logs/interview_{session_id}.jsonl and report TTFA latency metrics."""
    log_path = BACKEND_DIR / "debug_logs" / f"interview_{session_id}.jsonl"
    assert log_path.exists(), f"Expected debug log file at {log_path}"

    metrics: list[dict[str, Any]] = []
    interrupt_events: list[dict[str, Any]] = []
    error_events: list[dict[str, Any]] = []

    for line in log_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        record = json.loads(line)
        if record.get("dir") == "metric":
            data = record.get("data", {})
            if data.get("event") == "turn_metrics":
                metrics.append(data)
            elif data.get("event") == "interrupt":
                interrupt_events.append(data)
        elif record.get("dir") == "error":
            error_events.append(record.get("data", {}))

    assert not error_events, f"Unexpected error events in debug log: {error_events}"
    assert len(metrics) >= 5, f"Expected >=5 turn_metrics records, found {len(metrics)}"
    assert len(interrupt_events) >= 1, "Expected interrupt metric event in debug log"
    assert any(ev.get("was_active") is True for ev in interrupt_events), (
        f"Expected active interrupt event, got {interrupt_events}"
    )

    print("\n=== Measured Turn TTFA Latencies ===")
    for idx, m in enumerate(metrics, start=1):
        llm_ms = m.get("llm_first_sentence_ms")
        tts_ms = m.get("tts_first_audio_ms")
        ttfa_ms = m.get("total_ttfa_ms")
        sentences_count = m.get("sentences_count")
        print(
            f"  Turn {idx} (greeting={m.get('is_greeting')}, stage={m.get('stage')}, "
            f"sentences={sentences_count}): "
            f"llm_first_sentence_ms={llm_ms}ms | "
            f"tts_first_audio_ms={tts_ms}ms | "
            f"total_ttfa_ms={ttfa_ms}ms"
        )
        assert isinstance(sentences_count, int) and sentences_count >= 1, (
            f"Invalid sentences_count: {sentences_count}"
        )
        assert isinstance(ttfa_ms, (int, float)) and ttfa_ms > 0, f"Invalid TTFA: {ttfa_ms}"
        assert ttfa_ms < 10000, f"Unreasonably high TTFA ({ttfa_ms}ms)"

    avg_ttfa = sum(m["total_ttfa_ms"] for m in metrics) / len(metrics)
    print(f"  Average total_ttfa_ms across {len(metrics)} completed turns: {avg_ttfa:.2f}ms")
    return metrics


def main() -> None:
    """Launch uvicorn, execute full E2E smoke suite, and clean up subprocess."""
    cmd = [
        sys.executable,
        "-m",
        "uvicorn",
        "app:app",
        "--host",
        TEST_HOST,
        "--port",
        str(TEST_PORT),
    ]
    proc = subprocess.Popen(
        cmd,
        cwd=str(BACKEND_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    try:
        with httpx.Client(timeout=60.0) as client:
            wait_for_health(client)
            print(f"[SERVER] Uvicorn healthy at {BASE_URL}")

            assert_all_poses_valid()
            pdf_bytes = build_resume_pdf_bytes()
            run_http_edge_cases(client, pdf_bytes)

            # Start real interview session (Vertex AI PDF parsing)
            start_resp = client.post(
                f"{BASE_URL}/api/interview/start",
                files={"resume": ("aarav_mehta_resume.pdf", pdf_bytes, "application/pdf")},
                data={"role": "Senior Backend Engineer", "difficulty": "strict"},
            )
            assert start_resp.status_code == 200, (
                f"/api/interview/start failed ({start_resp.status_code}): {start_resp.text}"
            )
            start_data = start_resp.json()
            session_id = start_data["session_id"]
            assert session_id, "Missing session_id"
            assert start_data["candidate_name"], "Missing candidate_name"
            assert start_data["blueprint_summary"], "Missing blueprint_summary"
            assert start_data["opening_stage"] == "intro", (
                f"Expected opening_stage='intro', got {start_data['opening_stage']}"
            )
            assert isinstance(start_data.get("tech_stack"), list), (
                f"Expected tech_stack list, got {type(start_data.get('tech_stack'))}"
            )
            print(
                f"[START] Session {session_id} created for {start_data['candidate_name']} "
                f"(opening_stage={start_data['opening_stage']}, tech_stack={start_data['tech_stack']})"
            )

            # Live WebSocket interview + barge-in
            asyncio.run(run_ws_interview(session_id))

            # Post-interview evaluation
            eval_resp = client.post(f"{BASE_URL}/api/interview/{session_id}/evaluate")
            assert eval_resp.status_code == 200, (
                f"/evaluate failed ({eval_resp.status_code}): {eval_resp.text}"
            )
            scorecard = ScorecardResponse.model_validate(eval_resp.json())
            assert len(scorecard.strengths) > 0, "Expected non-empty strengths"
            assert len(scorecard.question_breakdown) > 0, "Expected non-empty question_breakdown"
            print(
                f"[EVAL] Scorecard OK: overall_score={scorecard.overall_score}, "
                f"hiring_signal={scorecard.hiring_signal!r}, "
                f"rubric={scorecard.rubric.model_dump()}"
            )

            # Inspect debug log & TTFA latencies
            inspect_debug_log(session_id)
            print("\nALL SMOKE TEST CHECKS PASSED!")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


if __name__ == "__main__":
    main()
