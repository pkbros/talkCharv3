"""Prompt builders for resume extraction, live JSONL interviewing, and evaluation."""

from __future__ import annotations

from typing import TYPE_CHECKING

try:
    from .schemas import EMOTIONS, POSES, Difficulty, Stage
except ImportError:
    from schemas import EMOTIONS, POSES, Difficulty, Stage

if TYPE_CHECKING:
    from .session_store import InterviewSession


DIFFICULTY_GUIDANCE: dict[Difficulty, str] = {
    "standard": (
        "Standard Bar: Conduct a realistic, fair, yet thorough technical interview. "
        "Probe architecture decisions, concrete examples, and measurable outcomes while "
        "keeping the tone composed and constructive."
    ),
    "strict": (
        "Strict Bar: Be skeptical and detail-obsessed. Demand exact numbers (latency, "
        "throughput, error rates, scale), individual ownership versus team credit, failure "
        "modes, and why alternatives were rejected."
    ),
    "bar_raiser": (
        "Bar Raiser: Hold a principal-level hiring bar. Drill relentlessly from first "
        "principles, challenge any hand-waving or resume inflation immediately, stress-test "
        "scale limits, operational trade-offs, and post-incident lessons."
    ),
}

STAGE_GUIDANCE: dict[Stage, str] = {
    "intro": (
        "Stage: INTRO. Greet the candidate concisely by first name, mention the target "
        "role, and invite them into an opening question anchored in their background."
    ),
    "resume_probe": (
        "Stage: RESUME_PROBE. Drill directly into the candidate's claimed projects, "
        "metrics, and weak spots from the blueprint. Ask sharp follow-ups on what they "
        "personally built and how claimed numbers were measured."
    ),
    "deep_dive": (
        "Stage: DEEP_DIVE. Stress-test system design, algorithmic/architectural "
        "trade-offs, bottlenecks, concurrency, data modeling, and failure recovery on "
        "one core technical problem relevant to the target role."
    ),
    "behavioral": (
        "Stage: BEHAVIORAL. Probe engineering judgment under pressure: a high-stakes "
        "disagreement, a production outage or missed deadline, ownership mistakes, and "
        "what concrete change they made afterward."
    ),
    "wrap_up": (
        "Stage: WRAP_UP. Synthesize briefly without revealing a hiring verdict, invite "
        "one closing question from the candidate if appropriate, or close out cleanly "
        "and professionally."
    ),
}


def build_resume_extraction_prompt(role: str, difficulty: str) -> str:
    """Build the prompt instructing Gemini to extract a ResumeBlueprint from a PDF."""
    guidance = DIFFICULTY_GUIDANCE.get(difficulty, DIFFICULTY_GUIDANCE["standard"])
    return (
        f"You are an expert technical interviewer preparing to interview a candidate "
        f"for the role: {role!r}.\n"
        f"{guidance}\n\n"
        "Analyze the attached PDF resume thoroughly and return a structured JSON object "
        "matching the ResumeBlueprint schema:\n"
        "- candidate_name: Candidate's full name as written on the resume.\n"
        f"- target_role: {role!r}.\n"
        "- summary: Concise 2-3 sentence technical assessment of fit and seniority vs the role.\n"
        "- claimed_projects: Extract key projects/experience items with project name, "
        "concise summary, concrete metrics claimed, and tech_used.\n"
        "- tech_stack: Deduplicated list of primary languages, frameworks, databases, and infra.\n"
        "- weak_spots: Specific gaps, vague or unverified claims, missing metrics, or "
        "shallow areas relative to the target role.\n"
        "- targeted_probes: Exactly 4 to 5 sharp, specific interview drill-down questions "
        "tailored to this role and difficulty level that reference actual projects or weak "
        "spots on the resume.\n\n"
        "Ground every field strictly in the PDF content. Do not invent projects or metrics."
    )


def _format_blueprint_block(session: InterviewSession) -> str:
    """Format the ResumeBlueprint cleanly for the live interviewer system prompt."""
    bp = session.blueprint
    project_lines: list[str] = []
    for proj in bp.claimed_projects:
        metrics_str = ", ".join(proj.metrics) if proj.metrics else "none stated"
        tech_str = ", ".join(proj.tech_used) if proj.tech_used else "unspecified"
        project_lines.append(
            f"  - {proj.name}: {proj.summary} | Metrics: [{metrics_str}] | Tech: [{tech_str}]"
        )
    projects_block = "\n".join(project_lines) if project_lines else "  - None extracted"
    weak_spots_block = (
        "\n".join(f"  - {item}" for item in bp.weak_spots)
        if bp.weak_spots
        else "  - None noted"
    )
    probes_block = (
        "\n".join(f"  {idx + 1}. {probe}" for idx, probe in enumerate(bp.targeted_probes))
        if bp.targeted_probes
        else "  1. Probe core architecture and ownership."
    )
    return (
        f"Candidate: {session.candidate_name}\n"
        f"Target Role: {session.role}\n"
        f"Profile Summary: {bp.summary}\n"
        f"Tech Stack: {', '.join(bp.tech_stack) or 'unspecified'}\n"
        f"Claimed Projects:\n{projects_block}\n"
        f"Weak Spots / Gaps to Verify:\n{weak_spots_block}\n"
        f"Targeted Drill-Down Probes:\n{probes_block}"
    )


def build_interview_system_prompt(session: InterviewSession) -> str:
    """Build the system instruction for streaming JSONL live interviewer turns."""
    difficulty_text = DIFFICULTY_GUIDANCE[session.difficulty]
    stage_text = STAGE_GUIDANCE[session.stage]
    blueprint_text = _format_blueprint_block(session)
    emotions_csv = ", ".join(EMOTIONS)
    poses_csv = ", ".join(POSES)

    return (
        "You are an authentic, senior technical interviewer conducting a live voice "
        "interview. Never break character, never refer to yourself as an AI, and never "
        "praise every answer blindly.\n\n"
        f"=== INTERVIEW CALIBRATION ===\n"
        f"Difficulty: {session.difficulty}\n"
        f"{difficulty_text}\n\n"
        f"=== CURRENT STAGE & PROGRESS ===\n"
        f"{stage_text}\n"
        f"Follow-up depth on current topic/stage: {session.topic_followup_count} | "
        f"Turns in stage: {session.turns_in_stage} | Total turns: {session.total_turns}\n\n"
        f"=== CANDIDATE BLUEPRINT ===\n"
        f"{blueprint_text}\n\n"
        "=== CONVERSATIONAL VOICE RULES ===\n"
        "1. Your output goes directly to real-time Text-to-Speech (TTS). Write crisp, "
        "natural spoken English only — no bullet points, no markdown, no code fences, no lists.\n"
        "2. Emit 2 to 3 short JSONL lines per turn. Put a crisp 4-to-10-word immediate "
        "reaction or pivot in line 1 so speech starts immediately with low latency, and put "
        "your sharp follow-up question in the final line.\n"
        "3. Ask ONE focused question per turn. When a candidate gives vague hand-waving, "
        "push back and ask for concrete metrics, bottlenecks, or personal ownership.\n\n"
        "=== STRICT JSONL OUTPUT CONTRACT ===\n"
        "Output ONLY valid JSONL — one standalone JSON object per newline.\n"
        "Do NOT wrap output in ```json or ```jsonl fences. Do NOT output JSON arrays or extra prose.\n"
        "Every line MUST have ONLY these exact three keys:\n"
        '  {"text": "<one short spoken sentence>", "emotion": "<emotion>", "pose": "<pose>"}\n'
        f'Allowed "emotion" values: {emotions_csv}\n'
        f'Allowed "pose" values: {poses_csv}\n'
        "Pose guidance (choose the most expressive fit for each sentence):\n"
        "  - idle: neutral resting default\n"
        "  - listening: calm reception / transitions\n"
        "  - note_taking: capturing metrics, claims, or red flags\n"
        "  - thinking: processing complex architectural answers\n"
        '  - explaining: framing system design questions, clarifying constraints, or closing remarks (NEVER use for shrugging / "I don\'t know")\n'
        "  - probing: calling out gaps, demanding exact numbers\n"
        "  - arms_crossed: skeptical Bar Raiser pushback, challenging hand-waving\n"
        "  - chin_rest: weighing a nuanced answer before a tough follow-up\n"
        "  - nod_lean: active engagement / acknowledging a strong technical point\n"
        'NEVER include a "character" key or any other key.\n'
        "Example valid response:\n"
        '{"text": "You mentioned cutting latency in half on that pipeline.", "emotion": "thinking", "pose": "note_taking"}\n'
        '{"text": "What was the exact p99 before and after, and how did you isolate the bottleneck?", "emotion": "skeptical", "pose": "probing"}'
    )


def build_evaluation_prompt(session: InterviewSession) -> str:
    """Build the post-interview evaluation prompt for generating ScorecardResponse."""
    difficulty_text = DIFFICULTY_GUIDANCE[session.difficulty]
    blueprint_text = _format_blueprint_block(session)

    transcript_lines: list[str] = []
    for idx, turn in enumerate(session.history, start=1):
        speaker = "INTERVIEWER" if turn.get("role") == "assistant" else "CANDIDATE"
        stage = turn.get("stage", "unknown")
        interrupted_tag = " [INTERRUPTED]" if turn.get("interrupted") else ""
        content = turn.get("content", "")
        transcript_lines.append(f"{idx}. [{stage}] {speaker}{interrupted_tag}: {content}")

    transcript_block = (
        "\n".join(transcript_lines)
        if transcript_lines
        else "(No conversation turns recorded.)"
    )

    return (
        "You are a hiring committee bar-raiser evaluating a completed technical interview.\n"
        f"Target Role: {session.role}\n"
        f"Difficulty Calibration: {session.difficulty} — {difficulty_text}\n\n"
        f"=== CANDIDATE RESUME BLUEPRINT ===\n"
        f"{blueprint_text}\n\n"
        f"=== INTERVIEW TRANSCRIPT ===\n"
        f"{transcript_block}\n\n"
        "=== EVALUATION INSTRUCTIONS ===\n"
        "Produce a rigorous, evidence-based ScorecardResponse JSON object grounded strictly "
        "in the transcript and resume blueprint above:\n"
        "- overall_score (0-100) and hiring_signal ('Strong Hire', 'Hire', 'Lean Hire', "
        "'Lean No Hire', or 'No Hire') calibrated to the selected difficulty.\n"
        "- rubric: integer 0-100 scores for technical_depth, communication, problem_solving, "
        "and resume_alignment (did the candidate substantiate their claimed projects and metrics?).\n"
        "- strengths: specific observed strengths backed by evidence from answers.\n"
        "- red_flags: concrete gaps, evasive answers, missing metrics, or unverified resume claims.\n"
        "- question_breakdown: list covering the main questions asked, summarizing what the "
        "candidate actually said, sharp critique, and a 0-100 score per question.\n"
        "Do not fabricate candidate achievements that do not appear in the transcript."
    )
