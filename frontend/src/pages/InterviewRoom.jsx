import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import InterviewerAvatar from "../avatar/InterviewerAvatar";
import { useAudioPlayer } from "../hooks/useAudioPlayer";
import { useInterviewSocket } from "../hooks/useInterviewSocket";
import { useVoiceCapture } from "../hooks/useVoiceCapture";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "http://localhost:8000";

const INTERVIEW_STAGES = [
  { id: "intro", label: "Intro" },
  { id: "resume_probe", label: "Resume Probe" },
  { id: "deep_dive", label: "Deep Dive" },
  { id: "behavioral", label: "Behavioral" },
  { id: "wrap_up", label: "Wrap Up" },
];

const DIFFICULTY_LABELS = {
  standard: "Standard",
  strict: "Strict",
  bar_raiser: "Bar Raiser",
};

const STATE_LABELS = {
  speaking: "Speaking",
  thinking: "Thinking",
  listening: "Listening",
};

function normalizeStage(rawStage) {
  if (!rawStage) return "intro";
  return String(rawStage).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function formatStageLabel(rawStage) {
  const normalized = normalizeStage(rawStage);
  const found = INTERVIEW_STAGES.find((s) => s.id === normalized);
  if (found) return found.label;
  return normalized
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

async function extractErrorMessage(response) {
  const fallback = `Evaluation failed with HTTP ${response.status}`.trim();
  try {
    const text = await response.text();
    if (!text) return fallback;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.detail === "string") return parsed.detail;
      if (typeof parsed?.message === "string") return parsed.message;
      return text;
    } catch {
      return text;
    }
  } catch {
    return fallback;
  }
}

/**
 * Screen 2: Live Micro1-style dark studio interview room with 2D avatar,
 * real-time audio/visemes, voice barge-in, transcript drawer, and evaluation trigger.
 */
export default function InterviewRoom({
  sessionData,
  transcriptLog,
  setTranscriptLog,
  onEvaluationComplete,
}) {
  const [isDrawerOpen, setIsDrawerOpen] = useState(true);
  const [headphonesMode, setHeadphonesMode] = useState(() => {
    try {
      return window.localStorage.getItem("talkchar_headphones_mode") === "true";
    } catch {
      return false;
    }
  });
  const [textDraft, setTextDraft] = useState("");
  const [isEvaluating, setIsEvaluating] = useState(false);
  const [evalError, setEvalError] = useState(null);
  const [sendError, setSendError] = useState(null);
  const [dismissedMicError, setDismissedMicError] = useState(null);
  const [hasReceivedGreeting, setHasReceivedGreeting] = useState(false);
  const [holdHint, setHoldHint] = useState(null);

  const hasStartedGreetingRef = useRef(false);
  const isInterviewerTurnActiveRef = useRef(false);
  const silenceNudgeCountRef = useRef(0);
  const holdTimerRef = useRef(null);
  const confirmCommittedSubmissionRef = useRef(null);
  const currentStageRef = useRef(
    normalizeStage(sessionData?.opening_stage || "intro")
  );
  const transcriptEndRef = useRef(null);
  const textInputRef = useRef(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "talkchar_headphones_mode",
        String(headphonesMode)
      );
    } catch {
      // Ignore storage errors (e.g., private browsing).
    }
  }, [headphonesMode]);

  const {
    enqueueSentence,
    stopImmediately,
    warmUpAudio,
    isSpeaking,
    currentCaption,
    viseme,
    emotion,
    pose,
    phoneme,
  } = useAudioPlayer();

  const handleSocketSentence = useCallback(
    (payload) => {
      setHasReceivedGreeting(true);
      setHoldHint(null);
      enqueueSentence(payload);
      const rawText =
        typeof payload === "string"
          ? payload
          : (payload?.text ?? payload?.sentence ?? "");
      const text = typeof rawText === "string" ? rawText.trim() : "";
      if (!text) return;

      const turnId = payload?.turn_id ?? payload?.turnId ?? null;
      const entryStage = normalizeStage(
        payload?.stage || currentStageRef.current
      );

      setTranscriptLog((prev) => {
        const last = prev[prev.length - 1];
        const canAppend =
          last &&
          last.speaker === "interviewer" &&
          (turnId != null
            ? last.turnId === turnId
            : isInterviewerTurnActiveRef.current);

        if (canAppend) {
          const next = [...prev];
          next[next.length - 1] = {
            ...last,
            text: `${last.text} ${text}`.trim(),
            stage: entryStage || last.stage,
          };
          return next;
        }

        isInterviewerTurnActiveRef.current = true;
        return [
          ...prev,
          {
            id: `int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            speaker: "interviewer",
            text,
            stage: entryStage,
            turnId,
            timestamp: new Date().toISOString(),
          },
        ];
      });
    },
    [enqueueSentence, setTranscriptLog]
  );

  const handleSocketTurnDone = useCallback(() => {
    setHasReceivedGreeting(true);
    isInterviewerTurnActiveRef.current = false;
  }, []);

  const handleSocketTurnHold = useCallback((data) => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current);
    }
    setHoldHint({
      pose: data?.pose || "nod_lean",
      emotion: data?.emotion || "neutral",
    });
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      setHoldHint(null);
    }, 3000);
  }, []);

  const handleSocketTurnCommitted = useCallback(
    (data) => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      setHoldHint(null);
      const committedText = String(data?.text || "").trim();
      if (committedText) {
        silenceNudgeCountRef.current = 0;
        isInterviewerTurnActiveRef.current = false;
        setSendError(null);
        setTranscriptLog((prev) => [
          ...prev,
          {
            id: `cand-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            speaker: "candidate",
            text: committedText,
            stage: currentStageRef.current,
            turnId: null,
            timestamp: new Date().toISOString(),
          },
        ]);
      }
      confirmCommittedSubmissionRef.current?.();
    },
    [setTranscriptLog]
  );

  const handleSocketStateChange = useCallback((nextState) => {
    if (nextState?.stage) {
      currentStageRef.current = normalizeStage(nextState.stage);
    }
  }, []);

  const handleSocketError = useCallback(() => {
    // Error details flow through lastError from useInterviewSocket.
  }, []);

  const {
    connectionStatus,
    avatarState,
    stage,
    ttfaMs,
    lastError,
    clearError,
    startGreeting,
    sendAnswer,
    sendInterrupt,
    sendSilenceNudge,
    disconnect,
  } = useInterviewSocket({
    sessionId: sessionData.session_id,
    onSentence: handleSocketSentence,
    onTurnDone: handleSocketTurnDone,
    onTurnHold: handleSocketTurnHold,
    onTurnCommitted: handleSocketTurnCommitted,
    onStateChange: handleSocketStateChange,
    onError: handleSocketError,
  });

  const activeStage = normalizeStage(stage || sessionData.opening_stage);

  useEffect(() => {
    currentStageRef.current = activeStage;
  }, [activeStage]);

  const handleCandidateSubmit = useCallback(
    (rawText) => {
      const cleaned = String(rawText || "").trim();
      if (!cleaned || isEvaluating) return;

      warmUpAudio();
      stopImmediately();
      setHoldHint(null);
      isInterviewerTurnActiveRef.current = false;
      silenceNudgeCountRef.current = 0;

      const sent = sendAnswer(cleaned, { tentative: false });
      if (!sent) {
        setSendError("Cannot send answer: interview WebSocket is not connected.");
        return;
      }

      setSendError(null);
      setTranscriptLog((prev) => [
        ...prev,
        {
          id: `cand-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          speaker: "candidate",
          text: cleaned,
          stage: currentStageRef.current,
          turnId: null,
          timestamp: new Date().toISOString(),
        },
      ]);
    },
    [isEvaluating, warmUpAudio, stopImmediately, sendAnswer, setTranscriptLog]
  );

  const handleTentativeSubmit = useCallback(
    (rawText) => {
      const cleaned = String(rawText || "").trim();
      if (!cleaned || isEvaluating) return;
      warmUpAudio();
      sendAnswer(cleaned, { tentative: true });
    },
    [isEvaluating, warmUpAudio, sendAnswer]
  );

  const handleCancelTentative = useCallback(() => {
    setHoldHint(null);
    sendInterrupt();
  }, [sendInterrupt]);

  const handleInterrupt = useCallback(() => {
    warmUpAudio();
    stopImmediately();
    setHoldHint(null);
    sendInterrupt();
    isInterviewerTurnActiveRef.current = false;
  }, [warmUpAudio, stopImmediately, sendInterrupt]);

  const normalizedConn = String(connectionStatus || "disconnected").toLowerCase();
  const isSocketConnected =
    normalizedConn === "connected" || normalizedConn === "open";
  const connClass =
    isSocketConnected
      ? "is-connected"
      : normalizedConn === "connecting" || normalizedConn === "reconnecting"
      ? "is-connecting"
      : normalizedConn === "error"
      ? "is-error"
      : "is-disconnected";

  const isInterviewerSpeaking = isSpeaking || avatarState === "speaking";
  const effectiveAvatarState = isSpeaking
    ? "speaking"
    : avatarState || "listening";
  const isInterviewerThinking = effectiveAvatarState === "thinking";
  const techStack = useMemo(
    () => (Array.isArray(sessionData?.tech_stack) ? sessionData.tech_stack : []),
    [sessionData?.tech_stack]
  );

  const {
    isSupported,
    isMuted,
    isListening,
    isSpeechActive,
    isPushToTalkActive,
    micStatus,
    transcript,
    interimTranscript,
    pendingDraft,
    micError,
    toggleMute,
    submitNow,
    confirmCommittedSubmission,
    resumeListening,
    discardDraft,
    resetTranscript,
  } = useVoiceCapture({
    isSessionActive: isSocketConnected && hasReceivedGreeting && !isEvaluating,
    isInterviewerSpeaking,
    isInterviewerThinking,
    headphonesMode,
    techStack,
    autoSubmitSilenceMs: 1800,
    tentativeSilenceMs: 2000,
    hardSilenceMs: 4500,
    onSubmit: handleCandidateSubmit,
    onTentativeSubmit: handleTentativeSubmit,
    onCancelTentative: handleCancelTentative,
    onBargeIn: handleInterrupt,
  });

  useEffect(() => {
    confirmCommittedSubmissionRef.current = confirmCommittedSubmission;
  }, [confirmCommittedSubmission]);

  // Trigger opening greeting once WebSocket connects on room mount.
  useEffect(() => {
    const status = String(connectionStatus || "").toLowerCase();
    if (
      (status === "connected" || status === "open") &&
      !hasStartedGreetingRef.current
    ) {
      hasStartedGreetingRef.current = true;
      startGreeting();
    }
  }, [connectionStatus, startGreeting]);

  // Auto-scroll transcript drawer when new messages arrive.
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcriptLog]);

  // Clean up audio playback and socket on unmount.
  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
      }
      stopImmediately();
      disconnect();
    };
  }, [stopImmediately, disconnect]);

  const activeStageIndex = INTERVIEW_STAGES.findIndex(
    (item) => item.id === activeStage
  );

  const activeMicError =
    micError && micError !== dismissedMicError ? micError : null;
  const visibleError =
    evalError || sendError || lastError || activeMicError || null;

  const dismissVisibleError = () => {
    if (evalError) setEvalError(null);
    if (sendError) setSendError(null);
    if (lastError && typeof clearError === "function") clearError();
    if (micError) setDismissedMicError(micError);
  };

  const liveUserSpeech = useMemo(() => {
    return [transcript, interimTranscript].filter(Boolean).join(" ").trim();
  }, [transcript, interimTranscript]);

  // 2-stage interviewer silence nudge: 22s check-in -> 44s move on.
  useEffect(() => {
    if (
      !isSocketConnected ||
      !hasReceivedGreeting ||
      isEvaluating ||
      isMuted ||
      isInterviewerSpeaking ||
      isInterviewerThinking ||
      Boolean(liveUserSpeech) ||
      Boolean(pendingDraft) ||
      Boolean(textDraft.trim()) ||
      silenceNudgeCountRef.current >= 2
    ) {
      return undefined;
    }

    const timerId = setTimeout(() => {
      if (silenceNudgeCountRef.current >= 2) return;
      const nextLevel = silenceNudgeCountRef.current + 1;
      silenceNudgeCountRef.current = nextLevel;
      sendSilenceNudge(nextLevel);
    }, 22000);

    return () => clearTimeout(timerId);
  }, [
    isSocketConnected,
    hasReceivedGreeting,
    isEvaluating,
    isMuted,
    isInterviewerSpeaking,
    isInterviewerThinking,
    liveUserSpeech,
    pendingDraft,
    textDraft,
    sendSilenceNudge,
  ]);

  const handleTextFormSubmit = (event) => {
    event.preventDefault();
    const cleaned = textDraft.trim();
    if (!cleaned || isEvaluating) return;
    handleCandidateSubmit(cleaned);
    setTextDraft("");
    if (typeof resetTranscript === "function") {
      resetTranscript();
    }
  };

  const handleEndAndEvaluate = async () => {
    if (isEvaluating) return;
    setEvalError(null);
    setSendError(null);
    setIsEvaluating(true);

    stopImmediately();
    discardDraft();
    disconnect();

    try {
      const response = await fetch(
        `${API_BASE}/api/interview/${encodeURIComponent(
          sessionData.session_id
        )}/evaluate`,
        {
          method: "POST",
        }
      );

      if (!response.ok) {
        const message = await extractErrorMessage(response);
        throw new Error(message);
      }

      const scorecard = await response.json();
      onEvaluationComplete(scorecard);
    } catch (err) {
      setEvalError(
        err instanceof Error
          ? err.message
          : "Failed to evaluate interview. Please retry."
      );
      setIsEvaluating(false);
    }
  };

  const canInterrupt =
    effectiveAvatarState === "speaking" || effectiveAvatarState === "thinking";
  const hasLiveSpeech = Boolean(liveUserSpeech) && !isMuted;

  const handleEditDraftInTextBox = () => {
    if (!pendingDraft) return;
    setTextDraft(pendingDraft);
    discardDraft();
    setIsDrawerOpen(true);
    requestAnimationFrame(() => {
      textInputRef.current?.focus();
    });
  };

  return (
    <div
      className="room-layout"
      onPointerDown={() => warmUpAudio()}
    >
      {/* Top Bar */}
      <header className="room-topbar">
        <div className="room-candidate-meta">
          <div className="room-logo-mark" aria-hidden="true">
            TC
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="room-candidate-name" title={sessionData.candidate_name}>
              {sessionData.candidate_name}
            </div>
            <div className="room-candidate-role">
              <span>{sessionData.role}</span>
              <span className="room-diff-tag">
                {DIFFICULTY_LABELS[sessionData.difficulty] || sessionData.difficulty}
              </span>
            </div>
          </div>
        </div>

        <nav className="room-stages" aria-label="Interview stages">
          {INTERVIEW_STAGES.map((item, idx) => {
            const isCurrent = item.id === activeStage;
            const isDone = activeStageIndex > idx;
            return (
              <span
                key={item.id}
                className={`room-stage-pill ${isCurrent ? "is-active" : ""} ${
                  isDone ? "is-done" : ""
                }`}
              >
                {item.label}
              </span>
            );
          })}
        </nav>

        <div className="room-status-group">
          <span className={`room-conn-pill ${connClass}`}>
            <span className="room-conn-dot" aria-hidden="true" />
            <span>{connectionStatus || "connecting"}</span>
          </span>

          {ttfaMs != null && (
            <span className="room-latency-badge" title="Time to first audio">
              TTFA: {Math.round(ttfaMs)}ms
            </span>
          )}

          <button
            type="button"
            className={`room-drawer-toggle ${isDrawerOpen ? "is-active" : ""}`}
            onClick={() => setIsDrawerOpen((open) => !open)}
          >
            {isDrawerOpen ? "Hide Drawer" : "Transcript & Blueprint"}
          </button>
        </div>
      </header>

      {/* Error Status Banner */}
      {visibleError && (
        <div className="room-error-wrap">
          <div className="studio-error-banner" role="alert">
            <div className="studio-error-banner__content">
              <strong>Issue:</strong>
              <span>{visibleError}</span>
            </div>
            <button
              type="button"
              className="studio-error-banner__dismiss"
              onClick={dismissVisibleError}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Center Stage + Collapsible Drawer */}
      <div className="room-main">
        <section className="room-stage-pane" aria-label="Interviewer stage">
          <div className="room-stage-hud">
            <div
              className="room-state-badge"
              data-state={effectiveAvatarState}
            >
              <span className="room-state-dot" aria-hidden="true" />
              <span>
                {STATE_LABELS[effectiveAvatarState] || effectiveAvatarState}
              </span>
            </div>

            <div className="room-debug-pill" title="Live avatar expression">
              {emotion || "neutral"} · {pose || "idle"}
              {phoneme ? ` · ${phoneme}` : ""}
            </div>
          </div>

          <div className="room-avatar-stage">
            <div
              className="room-aura-ring"
              data-state={effectiveAvatarState}
              aria-hidden="true"
            />
            <div className="room-avatar-frame">
              <InterviewerAvatar
                viseme={viseme}
                emotion={!isSpeaking && holdHint?.emotion ? holdHint.emotion : emotion}
                pose={!isSpeaking && holdHint?.pose ? holdHint.pose : pose}
                avatarState={effectiveAvatarState}
                className="ir-avatar"
              />
            </div>
          </div>

          <div className="room-caption-bar" aria-live="polite">
            {liveUserSpeech && (isListening || isPushToTalkActive) ? (
              <p className="room-caption-text is-candidate">
                <span className="room-caption-speaker">You:</span>
                {liveUserSpeech}
                {holdHint && (
                  <span className="room-waiting-pill" style={{ marginLeft: "10px" }}>
                    Keep going — I&apos;m listening...
                  </span>
                )}
              </p>
            ) : currentCaption ? (
              <p className="room-caption-text">
                <span className="room-caption-speaker">Interviewer:</span>
                {currentCaption}
              </p>
            ) : (
              <p className="room-caption-text is-placeholder">
                {holdHint
                  ? "Keep going — I'm listening..."
                  : effectiveAvatarState === "thinking"
                  ? "Reviewing your response and preparing the next probe..."
                  : micStatus === "paused_for_interviewer"
                  ? "Interviewer speaking — press Space to interrupt, or enable Headphones Mode for voice barge-in."
                  : isMuted
                  ? "Mic is muted — unmute, hold Space to talk, or type in the drawer."
                  : "Speak naturally — press Space when done, or type in the drawer."}
              </p>
            )}
          </div>
        </section>

        {isDrawerOpen && (
          <aside
            className="room-drawer"
            aria-label="Transcript and interview blueprint"
          >
            <div className="room-drawer-header">
              <h2 className="room-drawer-title">Transcript &amp; Blueprint</h2>
              <button
                type="button"
                className="setup-ghost-btn"
                onClick={() => setIsDrawerOpen(false)}
              >
                Close
              </button>
            </div>

            {sessionData.blueprint_summary && (
              <div className="room-blueprint-box">
                <div className="room-blueprint-label">Interview Blueprint</div>
                <p className="room-blueprint-text">
                  {sessionData.blueprint_summary}
                </p>
              </div>
            )}

            <div className="room-transcript-list">
              {transcriptLog.length === 0 ? (
                <div className="room-transcript-empty">
                  Conversation transcript will appear here once the interviewer
                  begins speaking.
                </div>
              ) : (
                transcriptLog.map((entry) => (
                  <article
                    key={entry.id}
                    className={`room-msg ${
                      entry.speaker === "interviewer"
                        ? "is-interviewer"
                        : "is-candidate"
                    }`}
                  >
                    <div className="room-msg-head">
                      <span className="room-msg-speaker">
                        {entry.speaker === "interviewer"
                          ? "Interviewer"
                          : sessionData.candidate_name || "Candidate"}
                      </span>
                      {entry.stage && (
                        <span className="room-msg-stage">
                          {formatStageLabel(entry.stage)}
                        </span>
                      )}
                    </div>
                    <p className="room-msg-body">{entry.text}</p>
                  </article>
                ))
              )}
              <div ref={transcriptEndRef} />
            </div>

            <div className="room-text-fallback">
              {!isSupported && (
                <div className="room-speech-note">
                  Web Speech API is unavailable in this browser — use the text
                  input below to answer.
                </div>
              )}
              <form className="room-text-form" onSubmit={handleTextFormSubmit}>
                <input
                  ref={textInputRef}
                  type="text"
                  className="room-text-input"
                  placeholder="Type an answer (text fallback)..."
                  value={textDraft}
                  disabled={isEvaluating}
                  onChange={(e) => setTextDraft(e.target.value)}
                />
                <button
                  type="submit"
                  className="room-send-btn"
                  disabled={isEvaluating || !textDraft.trim()}
                >
                  Send
                </button>
              </form>
            </div>
          </aside>
        )}
      </div>

      {/* Non-Fatal Mic Recovery Bar */}
      {(micStatus === "reconnecting" ||
        (micStatus === "draft_saved" && pendingDraft)) && (
        <div className="room-recovery-wrap" aria-live="polite">
          {micStatus === "reconnecting" ? (
            <div className="room-reconnecting-pill">
              <span className="room-reconnecting-dot" aria-hidden="true" />
              <span>Reconnecting mic — speech preserved...</span>
            </div>
          ) : (
            <div className="room-draft-strip" role="status">
              <div className="room-draft-content">
                <span className="room-draft-label">Draft saved</span>
                <span className="room-draft-preview" title={pendingDraft}>
                  “{pendingDraft}”
                </span>
              </div>
              <div className="room-draft-actions">
                <button
                  type="button"
                  className="room-draft-btn"
                  disabled={isEvaluating}
                  onClick={() => {
                    warmUpAudio();
                    resumeListening();
                  }}
                >
                  Keep Speaking
                </button>
                <button
                  type="button"
                  className="room-draft-btn is-primary"
                  disabled={isEvaluating}
                  onClick={() => {
                    warmUpAudio();
                    submitNow();
                  }}
                >
                  Send Now
                </button>
                <button
                  type="button"
                  className="room-draft-btn"
                  disabled={isEvaluating}
                  onClick={handleEditDraftInTextBox}
                >
                  Edit in Text Box
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bottom Call Control Bar */}
      <footer className="room-controls">
        <div className="room-controls-left">
          <button
            type="button"
            className={`room-ctrl-btn room-mic-btn ${
              !isMuted && isSupported ? "is-mic-active" : "is-mic-muted"
            } ${isSpeechActive && !isMuted ? "is-speech-active" : ""}`}
            disabled={!isSupported || isEvaluating}
            onClick={() => {
              setDismissedMicError(null);
              warmUpAudio();
              toggleMute();
            }}
            title={
              !isSupported
                ? "Microphone speech recognition is unsupported in this browser"
                : isMuted
                ? "Unmute microphone for hands-free listening"
                : "Mute microphone"
            }
          >
            <span className="room-mic-pulse-dot" aria-hidden="true" />
            <span>
              {!isSupported
                ? "Mic Unsupported"
                : isMuted
                ? "Unmute Mic"
                : "Mute Mic"}
            </span>
          </button>

          {micStatus === "paused_for_interviewer" && (
            <span className="room-waiting-pill" aria-live="polite">
              Waiting for interviewer...
            </span>
          )}

          {hasLiveSpeech && (
            <button
              type="button"
              className="room-ctrl-btn is-done-speaking"
              disabled={isEvaluating}
              onClick={() => {
                warmUpAudio();
                submitNow();
              }}
              title="Submit your answer immediately (0ms wait)"
            >
              <span>Done Speaking</span>
              <span className="room-kbd">Space</span>
            </button>
          )}

          {isMuted && isSupported && (
            <div
              className={`room-ptt-pill ${isPushToTalkActive ? "is-active" : ""}`}
            >
              <span className="room-kbd">Space</span>
              <span>
                {isPushToTalkActive ? "Talking..." : "Hold Space to Talk"}
              </span>
            </div>
          )}
        </div>

        <div className="room-controls-center">
          <div className="room-headphones-wrap">
            <button
              type="button"
              role="switch"
              aria-checked={headphonesMode}
              className={`room-ctrl-btn ${headphonesMode ? "is-toggle-on" : ""}`}
              disabled={isEvaluating}
              onClick={() => setHeadphonesMode((prev) => !prev)}
              title="Enable voice barge-in — best with headphones"
            >
              <span>Headphones Mode: {headphonesMode ? "ON" : "OFF"}</span>
            </button>
            <span className="room-headphones-hint">
              Enable voice barge-in — best with headphones
            </span>
          </div>

          <button
            type="button"
            className="room-ctrl-btn is-interrupt"
            disabled={!canInterrupt || isEvaluating}
            onClick={handleInterrupt}
          >
            Interrupt
          </button>
        </div>

        <div className="room-controls-right">
          <button
            type="button"
            className="room-end-btn"
            disabled={isEvaluating}
            onClick={handleEndAndEvaluate}
          >
            {isEvaluating ? (
              <>
                <span className="studio-spinner" aria-hidden="true" />
                <span>Evaluating Interview...</span>
              </>
            ) : (
              <span>End &amp; Evaluate Interview</span>
            )}
          </button>
        </div>
      </footer>
    </div>
  );
}
