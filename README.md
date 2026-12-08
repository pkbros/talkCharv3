# TalkChar v4.1 — AI Technical Interviewer

> A real-time, voice-driven AI technical interviewer featuring resume-grounded probing, pipelined Vertex AI streaming JSONL responses, Cartesia `sonic-3` speech synthesis with phoneme lip-sync, echo-guarded hands-free voice capture, mid-turn barge-in interruption, and a 60fps 9-pose 2D SVG studio avatar.

## Overview

TalkChar v4.1 conducts structured, adaptive technical interviews across five stages (`intro` → `resume_probe` → `deep_dive` → `behavioral` → `wrap_up`) calibrated to three strictness levels (`standard`, `strict`, `bar_raiser`):

1. **Setup & Resume Parsing (`SetupScreen`)** — Upload a candidate PDF resume, select or enter a target role, and choose interview strictness. Vertex AI extracts a structured `ResumeBlueprint` (claimed projects, metrics, `tech_stack`, weak spots, and targeted probes), and clicking start synchronously unlocks `sharedAudioContext` to prevent browser autoplay blocks.
2. **Live Studio Interview (`InterviewRoom`)** — Persistent WebSocket session with a pipelined LLM → TTS `asyncio.Queue` in `backend/app.py` for concurrent sentence generation and Cartesia `sonic-3` synthesis (`pcm_f32le` @ 44100 Hz + phoneme timestamps), driving a 9-pose, DOM-ref-driven 60fps 2D SVG avatar (`InterviewerAvatar` + `useMicroMotion.js`, zero `setState` in `rAF`).
   - **Hands-Free Voice UX:** Auto-arms after a 250ms cooldown with `Mute Mic`/`Unmute Mic`, contextual `Done Speaking (Space)`, Spacebar Push-to-Talk when muted, and progressive `SpeechRecognitionPhrase` biasing from `tech_stack`.
   - **Echo Guard & Barge-In:** `Headphones Mode` pauses the mic during AVNI's turn by default to prevent speaker echo, and enables live voice barge-in when toggled on with headphones.
   - **Resilient Recovery:** Automatic `"network"` retry and `draft_saved` recovery strip (`[Keep Speaking]`, `[Send Now]`, `[Edit in Text Box]`).
3. **Post-Interview Evaluation (`ScorecardScreen`)** — Generates a grounded `ScorecardResponse` with an overall score, hiring signal, 4-axis rubric (`technical_depth`, `communication`, `problem_solving`, `resume_alignment`), strengths, red flags, question-by-question breakdown, and JSON/Markdown export.

## Architecture

```
┌─────────────────────────┐
│  React + Vite Frontend  │  SetupScreen ─▶ InterviewRoom ─▶ ScorecardScreen
│  (2D SVG Avatar + Web   │  Web Audio PCM Player + Web Speech API + Barge-in
│   Audio + Speech API)   │
└───────────┬─────────────┘
            │ REST (start / evaluate) + WebSocket (/ws/interview/{session_id})
            ▼
┌───────────────────────────────────────────┐
│         FastAPI Backend (app.py)          │
│  SessionStore + JSONL Turn Orchestrator   │
└───────┬───────────────────────────┬───────┘
        │                           │
        ▼                           ▼
┌───────────────────┐     ┌───────────────────────┐
│ Vertex AI         │     │ Cartesia TTS          │
│ (google-genai)    │     │ (sonic-3 SSE)         │
│ - Resume PDF ->   │     │ - pcm_f32le @ 44100Hz │
│   ResumeBlueprint │     │ - Phoneme timestamps  │
│ - Streaming JSONL │     │ - Emotion/speed SSML  │
│ - Eval Scorecard  │     │                       │
└───────────────────┘     └───────────────────────┘
```

## Prerequisites

- **Python 3.10+** (with `backend/.venv` or virtualenv)
- **Node.js 18+**
- **LLM Provider (choose one via `LLM_PROVIDER=auto | vertex | gemini_api | groq`):**
  - **Vertex AI:** Google Cloud project with Application Default Credentials (`gcloud auth application-default login`)
  - **Gemini Developer API:** `GEMINI_API_KEY` (no GCP project required)
  - **Groq Fallback:** `GROQ_API_KEY` (uses `pypdf` for resume PDF text extraction)
- **Cartesia API Key** (`sonic-3` TTS access)

## Quick Start

### 1. Backend Setup

```powershell
cd backend
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
```

Copy `backend/.env.example` to `backend/.env` and configure your credentials:

```env
GOOGLE_CLOUD_PROJECT=your-gcp-project-id
GOOGLE_CLOUD_LOCATION=global
VERTEX_INTERVIEW_MODEL=gemini-3.5-flash-lite
VERTEX_EVAL_MODEL=gemini-3.8-flash

CARTESIA_API_KEY=your-cartesia-api-key
CARTESIA_VOICE_ID=6ccbfb76-1fc6-48f7-b71d-91ac6298247b
CARTESIA_MODEL=sonic-3
CARTESIA_LANGUAGE=en

ENABLE_DEBUG_LOGS=true
DEBUG_LOG_DIR=debug_logs
```

Start the FastAPI backend:

```powershell
cd backend
.venv\Scripts\python.exe -m uvicorn app:app --reload --host 0.0.0.0 --port 8000
```

Health check: `GET http://localhost:8000/api/health` → `{"status": "ok"}`.

### 2. Frontend Setup

```powershell
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173` in a Chromium-based browser for full Web Speech API voice capture (a text input drawer is also available in all browsers).

Optional frontend environment variables (`frontend/.env`):
- `VITE_API_BASE_URL` (default: `http://localhost:8000`)
- `VITE_WS_BASE_URL` (default: `ws://localhost:8000`)

## Verification & Testing

### End-to-End Smoke Test (Live Vertex AI + Cartesia)

Runs a live `uvicorn` server on port `8011` (`SMOKE_TEST_PORT`), checks HTTP 400/404 validation edge cases, runs greeting + 4 multi-turn `user_answer` exchanges + mid-turn `interrupt` barge-in, evaluates the session scorecard, and prints per-turn TTFA metrics from `backend/debug_logs/`:

```powershell
backend\.venv\Scripts\python.exe backend\tests\smoke_test.py
```

### Frontend Lint & Production Build

```powershell
cd frontend
npm run lint
npm run build
```

## Project Structure

```
TalkCharV3/
├── backend/
│   ├── app.py                  # FastAPI REST + WebSocket transport & turn orchestrator
│   ├── config.py               # Environment settings & google-genai Vertex AI client factory
│   ├── schemas.py              # Pydantic contracts (ResumeBlueprint, ScorecardResponse, enums)
│   ├── session_store.py        # In-memory session & stage-progression state machine
│   ├── interview_prompts.py    # Resume extraction, live JSONL, and evaluation prompts
│   ├── llm_service.py          # Vertex AI PDF parsing, streaming JSONL parser, and scoring
│   ├── tts_service.py          # Cartesia sonic-3 SSE client (timeout + bounded retry)
│   ├── requirements.txt        # Python dependencies
│   ├── .env.example            # Environment variable reference
│   └── tests/
│       └── smoke_test.py       # Standalone live E2E smoke test & TTFA latency reporter
├── frontend/
│   ├── src/
│   │   ├── App.jsx             # 3-screen state machine (setup -> interview -> scorecard)
│   │   ├── pages/
│   │   │   ├── SetupScreen.jsx
│   │   │   ├── InterviewRoom.jsx
│   │   │   └── ScorecardScreen.jsx
│   │   ├── audio/
│   │   │   └── sharedAudioContext.js
│   │   ├── hooks/
│   │   │   ├── useInterviewSocket.js
│   │   │   ├── useAudioPlayer.js
│   │   │   └── useVoiceCapture.js
│   │   └── avatar/
│   │       ├── InterviewerAvatar.jsx
│   │       ├── useMicroMotion.js
│   │       ├── visemeMap.js
│   │       └── avatar.css
│   └── package.json
└── README.md
```

## API & WebSocket Protocol

### REST Endpoints

- `GET /api/health` → `{"status": "ok"}`
- `POST /api/interview/start` (`multipart/form-data`: `resume` PDF, `role`, `difficulty`: `"standard" | "strict" | "bar_raiser"`)
  - Returns: `{"session_id", "candidate_name", "blueprint_summary", "opening_stage", "tech_stack"}`
- `POST /api/interview/{session_id}/evaluate`
  - Returns: `ScorecardResponse` (`overall_score`, `hiring_signal`, `rubric`, `strengths`, `red_flags`, `question_breakdown`)

### WebSocket (`/ws/interview/{session_id}`)

- **Client → Server:**
  - `{"type": "start_greeting"}`
  - `{"type": "user_answer", "text": "..."}`
  - `{"type": "interrupt"}`
- **Server → Client:**
  - `{"type": "state", "state": "listening | thinking | speaking", "stage": "intro | resume_probe | deep_dive | behavioral | wrap_up"}`
  - `{"type": "sentence", "turn_id": "...", "text": "...", "emotion": "...", "pose": "...", "audio_base64": "...", "sample_rate": 44100, "phonemes": [{"phoneme": "...", "start": 0.0, "end": 0.08}]}`
  - `{"type": "turn_done", "turn_id": "...", "stage": "..."}`
  - `{"type": "error", "message": "..."}`

**Allowed Avatar Emotions (6):** `neutral`, `warm`, `skeptical`, `thinking`, `impressed`, `serious`  
**Allowed Avatar Poses (9):** `idle`, `listening`, `note_taking`, `thinking`, `explaining`, `probing`, `arms_crossed`, `chin_rest`, `nod_lean`
