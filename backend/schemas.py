"""Shared Pydantic schemas and enum constants for the interview engine."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

DIFFICULTIES = ("standard", "strict", "bar_raiser")
STAGES = ("intro", "resume_probe", "deep_dive", "behavioral", "wrap_up")
EMOTIONS = ("neutral", "warm", "skeptical", "thinking", "impressed", "serious")
POSES = (
    "idle",
    "listening",
    "note_taking",
    "thinking",
    "explaining",
    "probing",
    "arms_crossed",
    "chin_rest",
    "nod_lean",
)

Difficulty = Literal["standard", "strict", "bar_raiser"]
Stage = Literal["intro", "resume_probe", "deep_dive", "behavioral", "wrap_up"]
Emotion = Literal["neutral", "warm", "skeptical", "thinking", "impressed", "serious"]
Pose = Literal[
    "idle",
    "listening",
    "note_taking",
    "thinking",
    "explaining",
    "probing",
    "arms_crossed",
    "chin_rest",
    "nod_lean",
]
AvatarState = Literal["listening", "thinking", "speaking"]
HiringSignal = Literal["Strong Hire", "Hire", "Lean Hire", "Lean No Hire", "No Hire"]


class ClaimedProject(BaseModel):
    """A project extracted from the candidate's resume PDF."""

    name: str
    summary: str
    metrics: list[str] = Field(default_factory=list)
    tech_used: list[str] = Field(default_factory=list)


class ResumeBlueprint(BaseModel):
    """Structured interview plan extracted from a candidate resume."""

    candidate_name: str
    target_role: str
    summary: str
    claimed_projects: list[ClaimedProject]
    tech_stack: list[str]
    weak_spots: list[str]
    targeted_probes: list[str] = Field(
        ...,
        description="4 to 5 sharp, specific technical or behavioral drill-down probes.",
    )


class InterviewStartResponse(BaseModel):
    """REST response returned when creating an interview session."""

    session_id: str
    candidate_name: str
    blueprint_summary: str
    opening_stage: Stage
    tech_stack: list[str] = Field(default_factory=list)


class ScorecardRubric(BaseModel):
    """Sub-scores across core evaluation axes (0-100)."""

    technical_depth: int = Field(..., ge=0, le=100)
    communication: int = Field(..., ge=0, le=100)
    problem_solving: int = Field(..., ge=0, le=100)
    resume_alignment: int = Field(..., ge=0, le=100)


class QuestionBreakdownItem(BaseModel):
    """Per-topic critique derived from the interview transcript."""

    question: str
    candidate_summary: str
    critique: str
    score: int = Field(..., ge=0, le=100)


class ScorecardResponse(BaseModel):
    """Final structured post-interview evaluation scorecard."""

    overall_score: int = Field(..., ge=0, le=100)
    hiring_signal: HiringSignal
    rubric: ScorecardRubric
    strengths: list[str]
    red_flags: list[str]
    question_breakdown: list[QuestionBreakdownItem]


class SentenceChunk(BaseModel):
    """Validated JSONL sentence chunk emitted during streaming interview turns."""

    text: str
    emotion: Emotion = "neutral"
    pose: Pose = "idle"
    action: Literal["hold"] | None = None
