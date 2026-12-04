"""In-memory interview session store with stage and turn state machine."""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any

try:
    from .schemas import (
        DIFFICULTIES,
        STAGES,
        Difficulty,
        ResumeBlueprint,
        ScorecardResponse,
        Stage,
    )
except ImportError:
    from schemas import (
        DIFFICULTIES,
        STAGES,
        Difficulty,
        ResumeBlueprint,
        ScorecardResponse,
        Stage,
    )

# Number of candidate responses in each stage before advancing to the next stage.
_STAGE_USER_TURN_LIMITS: dict[Stage, int] = {
    "intro": 1,
    "resume_probe": 3,
    "deep_dive": 3,
    "behavioral": 2,
}


@dataclass
class InterviewSession:
    """Mutable state for a single live interview session."""

    session_id: str
    candidate_name: str
    role: str
    difficulty: Difficulty
    blueprint: ResumeBlueprint
    stage: Stage = "intro"
    topic_followup_count: int = 0
    turns_in_stage: int = 0
    total_turns: int = 0
    history: list[dict[str, Any]] = field(default_factory=list)
    ended: bool = False
    scorecard: ScorecardResponse | None = None


def _next_stage(current: Stage) -> Stage:
    """Return the next stage in STAGES, capping at 'wrap_up'."""
    idx = STAGES.index(current)
    if idx + 1 >= len(STAGES):
        return "wrap_up"
    return STAGES[idx + 1]


class SessionStore:
    """Manages active interview sessions in memory."""

    def __init__(self) -> None:
        self._sessions: dict[str, InterviewSession] = {}

    def create_session(
        self,
        role: str,
        difficulty: Difficulty,
        blueprint: ResumeBlueprint,
    ) -> InterviewSession:
        """Create and store a new InterviewSession."""
        if difficulty not in DIFFICULTIES:
            raise ValueError(
                f"Invalid difficulty {difficulty!r}; expected one of {DIFFICULTIES}."
            )
        cleaned_role = role.strip()
        if not cleaned_role:
            raise ValueError("Target role must not be empty.")

        session_id = uuid.uuid4().hex[:12]
        session = InterviewSession(
            session_id=session_id,
            candidate_name=blueprint.candidate_name.strip() or "Candidate",
            role=cleaned_role,
            difficulty=difficulty,
            blueprint=blueprint,
        )
        self._sessions[session_id] = session
        return session

    def get_session(self, session_id: str) -> InterviewSession | None:
        """Retrieve a session by ID, or None if not found."""
        return self._sessions.get(session_id)

    def _require_session(self, session_id: str) -> InterviewSession:
        session = self._sessions.get(session_id)
        if session is None:
            raise KeyError(f"Unknown interview session: {session_id!r}")
        return session

    def record_user_turn(self, session_id: str, text: str) -> Stage:
        """Record a candidate utterance and advance stage when follow-up depth hits limit."""
        session = self._require_session(session_id)
        cleaned = text.strip()
        if not cleaned:
            raise ValueError("User turn text must not be empty.")

        session.history.append(
            {
                "role": "user",
                "content": cleaned,
                "stage": session.stage,
            }
        )
        session.topic_followup_count += 1
        session.turns_in_stage += 1
        session.total_turns += 1

        limit = _STAGE_USER_TURN_LIMITS.get(session.stage)
        if limit is not None and session.topic_followup_count >= limit:
            next_s = _next_stage(session.stage)
            if next_s != session.stage:
                session.stage = next_s
                session.topic_followup_count = 0
                session.turns_in_stage = 0

        return session.stage

    def record_assistant_turn(
        self,
        session_id: str,
        text: str,
        interrupted: bool = False,
    ) -> Stage:
        """Record an interviewer utterance and handle intro -> resume_probe transition."""
        session = self._require_session(session_id)
        cleaned = text.strip()
        if cleaned:
            session.history.append(
                {
                    "role": "assistant",
                    "content": cleaned,
                    "stage": session.stage,
                    "interrupted": interrupted,
                }
            )
            session.turns_in_stage += 1
            session.total_turns += 1

        if session.stage == "intro" and cleaned and not interrupted:
            session.stage = "resume_probe"
            session.topic_followup_count = 0
            session.turns_in_stage = 0

        return session.stage

    def set_scorecard(self, session_id: str, scorecard: ScorecardResponse) -> None:
        """Attach the final evaluation scorecard and mark the session as ended."""
        session = self._require_session(session_id)
        session.scorecard = scorecard
        session.ended = True


session_store = SessionStore()
