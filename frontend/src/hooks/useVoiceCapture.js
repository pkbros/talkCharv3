import { useCallback, useEffect, useRef, useState } from "react";

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export const RETRY_BACKOFF_MS = [400, 900, 1600];
export const AUTO_ARM_COOLDOWN_MS = 250;
export const MAX_PHRASES = 20;
export const PHRASE_BOOST = 3.5;

const TRANSIENT_ERROR_CODES = new Set(["network", "aborted"]);
const HARD_ERROR_CODES = new Set([
  "not-allowed",
  "audio-capture",
  "service-not-allowed",
]);

const ERROR_MESSAGES = {
  "not-allowed": "Microphone access was denied.",
  "service-not-allowed": "Speech recognition service is not allowed.",
  "audio-capture": "No microphone was found.",
  network: "Network error during speech recognition.",
};

/**
 * Determine whether the given DOM element is a text/form input where
 * Spacebar keystrokes must not trigger voice shortcuts.
 *
 * @param {Element|null|undefined} element
 * @returns {boolean}
 */
export function isEditableElement(element) {
  if (!element) return false;
  if (EDITABLE_TAGS.has(element.tagName)) return true;
  return Boolean(element.isContentEditable);
}

/**
 * Join transcript segments with single spaces, ignoring empty pieces.
 *
 * @param {...string} parts
 * @returns {string}
 */
export function joinTranscriptParts(...parts) {
  return parts
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" ");
}

/**
 * Classify a Web Speech API error code into recovery strategy.
 *
 * @param {string} errorCode
 * @returns {"ignore"|"phrases_unsupported"|"transient"|"hard"}
 */
export function classifyRecognitionError(errorCode) {
  if (errorCode === "no-speech") {
    return "ignore";
  }
  if (errorCode === "phrases-not-supported") {
    return "phrases_unsupported";
  }
  if (TRANSIENT_ERROR_CODES.has(errorCode)) {
    return "transient";
  }
  if (HARD_ERROR_CODES.has(errorCode)) {
    return "hard";
  }
  return "hard";
}

/**
 * Build up to MAX_PHRASES contextual biasing entries when SpeechRecognitionPhrase is available.
 *
 * @param {string[]} techStack
 * @param {Function|undefined} PhraseCtor
 * @returns {Array|null}
 */
export function buildSpeechRecognitionPhrases(techStack, PhraseCtor) {
  if (typeof PhraseCtor !== "function" || !Array.isArray(techStack)) {
    return null;
  }

  const seen = new Set();
  const phrases = [];

  for (const raw of techStack) {
    if (typeof raw !== "string") continue;
    const term = raw.trim();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    phrases.push(new PhraseCtor(term, PHRASE_BOOST));
    if (phrases.length >= MAX_PHRASES) break;
  }

  return phrases.length > 0 ? phrases : null;
}

/**
 * Pure transcript buffer helper for preserving committed speech across
 * segment restarts, transient errors, and draft handoff.
 */
export function createVoiceBuffer() {
  const state = {
    committedFinal: "",
    sessionFinal: "",
    interim: "",
  };

  return {
    state,
    setSession(sessionFinal, interim) {
      state.sessionFinal = sessionFinal || "";
      state.interim = interim || "";
    },
    snapshot() {
      state.committedFinal = joinTranscriptParts(
        state.committedFinal,
        state.sessionFinal,
        state.interim
      );
      state.sessionFinal = "";
      state.interim = "";
      return state.committedFinal;
    },
    getTranscript() {
      return joinTranscriptParts(state.committedFinal, state.sessionFinal);
    },
    getCombined() {
      return joinTranscriptParts(
        state.committedFinal,
        state.sessionFinal,
        state.interim
      );
    },
    clear() {
      state.committedFinal = "";
      state.sessionFinal = "";
      state.interim = "";
    },
  };
}

/**
 * Zero-latency hands-free Web Speech API voice capture hook.
 *
 * Features:
 * - Auto-arms after a 250ms cooldown when session is active and AVNI is idle.
 * - Echo-safe pause when AVNI speaks (headphonesMode=false) or barge-in (headphonesMode=true).
 * - Resilient transient error recovery (3x bounded backoff, draft preservation).
 * - Natural silence auto-submit + Spacebar instant flush / Push-to-Talk when muted.
 * - Progressive SpeechRecognitionPhrase contextual biasing.
 *
 * @param {object} options
 * @param {boolean} [options.isSessionActive=true]
 * @param {boolean} [options.isInterviewerSpeaking=false]
 * @param {boolean} [options.isInterviewerThinking=false]
 * @param {boolean} [options.headphonesMode=false]
 * @param {string[]} [options.techStack=[]]
 * @param {number} [options.autoSubmitSilenceMs=1800]
 * @param {(text: string) => void} [options.onSubmit]
 * @param {() => void} [options.onBargeIn]
 */
export function useVoiceCapture({
  isSessionActive = true,
  isInterviewerSpeaking = false,
  isInterviewerThinking = false,
  headphonesMode = false,
  techStack = [],
  autoSubmitSilenceMs = 1800,
  tentativeSilenceMs = 2000,
  hardSilenceMs = 4500,
  onSubmit,
  onTentativeSubmit,
  onCancelTentative,
  onBargeIn,
} = {}) {
  const initialSupported =
    typeof window !== "undefined" &&
    Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  const [isSupported, setIsSupported] = useState(initialSupported);
  const [isMuted, setIsMuted] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isSpeechActive, setIsSpeechActive] = useState(false);
  const [isPushToTalkActive, setIsPushToTalkActive] = useState(false);
  const [micStatus, setMicStatus] = useState(
    initialSupported ? "idle" : "unsupported"
  );
  const [transcript, setTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [pendingDraft, setPendingDraft] = useState("");
  const [micError, setMicError] = useState(null);

  const recognitionRef = useRef(null);
  const bufferRef = useRef(createVoiceBuffer());
  const isListeningRef = useRef(false);
  const isPushToTalkRef = useRef(false);
  const isMutedRef = useRef(isMuted);
  const micStatusRef = useRef(micStatus);
  const pausedForInterviewerRef = useRef(false);
  const suppressNextEndRef = useRef(false);
  const bargeInFiredRef = useRef(false);
  const phrasesSupportedRef = useRef(true);
  const retryCountRef = useRef(0);

  const silenceTimerRef = useRef(null);
  const hardSilenceTimerRef = useRef(null);
  const retryTimerRef = useRef(null);
  const autoArmTimerRef = useRef(null);
  const tentativeTextRef = useRef(null);

  const isSessionActiveRef = useRef(isSessionActive);
  const isInterviewerSpeakingRef = useRef(isInterviewerSpeaking);
  const isInterviewerThinkingRef = useRef(isInterviewerThinking);
  const headphonesModeRef = useRef(headphonesMode);
  const techStackRef = useRef(techStack);
  const autoSubmitSilenceMsRef = useRef(autoSubmitSilenceMs);
  const tentativeSilenceMsRef = useRef(tentativeSilenceMs);
  const hardSilenceMsRef = useRef(hardSilenceMs);
  const onSubmitRef = useRef(onSubmit);
  const onTentativeSubmitRef = useRef(onTentativeSubmit);
  const onCancelTentativeRef = useRef(onCancelTentative);
  const onBargeInRef = useRef(onBargeIn);

  useEffect(() => {
    isSessionActiveRef.current = isSessionActive;
    isInterviewerSpeakingRef.current = isInterviewerSpeaking;
    isInterviewerThinkingRef.current = isInterviewerThinking;
    headphonesModeRef.current = headphonesMode;
    techStackRef.current = techStack;
    autoSubmitSilenceMsRef.current = autoSubmitSilenceMs;
    tentativeSilenceMsRef.current = tentativeSilenceMs;
    hardSilenceMsRef.current = hardSilenceMs;
    onSubmitRef.current = onSubmit;
    onTentativeSubmitRef.current = onTentativeSubmit;
    onCancelTentativeRef.current = onCancelTentative;
    onBargeInRef.current = onBargeIn;

    if (!isInterviewerSpeaking) {
      bargeInFiredRef.current = false;
    }
  });

  const updateMicStatus = useCallback((nextStatus) => {
    micStatusRef.current = nextStatus;
    setMicStatus(nextStatus);
  }, []);

  const syncTranscriptState = useCallback(() => {
    setTranscript(bufferRef.current.getTranscript());
    setInterimTranscript(bufferRef.current.state.interim);
  }, []);

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (hardSilenceTimerRef.current !== null) {
      clearTimeout(hardSilenceTimerRef.current);
      hardSilenceTimerRef.current = null;
    }
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const clearAutoArmTimer = useCallback(() => {
    if (autoArmTimerRef.current !== null) {
      clearTimeout(autoArmTimerRef.current);
      autoArmTimerRef.current = null;
    }
  }, []);

  const applyPhrases = useCallback((recognition) => {
    if (!recognition || !phrasesSupportedRef.current || typeof window === "undefined") {
      return;
    }
    try {
      const phrases = buildSpeechRecognitionPhrases(
        techStackRef.current,
        window.SpeechRecognitionPhrase
      );
      if (phrases) {
        recognition.phrases = phrases;
      }
    } catch {
      // Ignore if browser rejects phrase assignment.
    }
  }, []);

  const abortRecognitionCleanly = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    suppressNextEndRef.current = true;
    try {
      recognition.abort();
    } catch {
      // Ignore if already stopped.
    }
  }, []);

  const resetTranscript = useCallback(() => {
    clearSilenceTimer();
    tentativeTextRef.current = null;
    bufferRef.current.clear();
    setTranscript("");
    setInterimTranscript("");
    setPendingDraft("");
  }, [clearSilenceTimer]);

  const triggerBargeInIfNeeded = useCallback(() => {
    if (
      isInterviewerSpeakingRef.current &&
      (headphonesModeRef.current || isPushToTalkRef.current) &&
      !bargeInFiredRef.current
    ) {
      bargeInFiredRef.current = true;
      onBargeInRef.current?.();
    }
  }, []);

  const confirmCommittedSubmission = useCallback(() => {
    clearSilenceTimer();
    clearRetryTimer();
    clearAutoArmTimer();
    tentativeTextRef.current = null;
    bufferRef.current.clear();
    setTranscript("");
    setInterimTranscript("");
    setPendingDraft("");
    setIsSpeechActive(false);

    if (isListeningRef.current) {
      isListeningRef.current = false;
      setIsListening(false);
      abortRecognitionCleanly();
    }

    if (
      micStatusRef.current === "listening" ||
      micStatusRef.current === "draft_saved" ||
      micStatusRef.current === "reconnecting"
    ) {
      updateMicStatus(isMutedRef.current ? "muted" : "idle");
    }
  }, [
    abortRecognitionCleanly,
    clearAutoArmTimer,
    clearRetryTimer,
    clearSilenceTimer,
    updateMicStatus,
  ]);

  const submitNow = useCallback(() => {
    clearSilenceTimer();
    clearRetryTimer();
    clearAutoArmTimer();
    tentativeTextRef.current = null;

    const fullText = bufferRef.current.getCombined();
    bufferRef.current.clear();
    setTranscript("");
    setInterimTranscript("");
    setPendingDraft("");
    setIsSpeechActive(false);

    if (isListeningRef.current) {
      isListeningRef.current = false;
      setIsListening(false);
      abortRecognitionCleanly();
    }

    if (
      micStatusRef.current === "listening" ||
      micStatusRef.current === "draft_saved" ||
      micStatusRef.current === "reconnecting"
    ) {
      updateMicStatus(isMutedRef.current ? "muted" : "idle");
    }

    if (fullText) {
      onSubmitRef.current?.(fullText);
    }

    return fullText;
  }, [
    abortRecognitionCleanly,
    clearAutoArmTimer,
    clearRetryTimer,
    clearSilenceTimer,
    updateMicStatus,
  ]);

  const scheduleAutoSubmit = useCallback(() => {
    clearSilenceTimer();
    if (isPushToTalkRef.current) {
      return;
    }

    if (typeof onTentativeSubmitRef.current !== "function") {
      const delay = Math.max(200, Number(autoSubmitSilenceMsRef.current) || 1800);
      silenceTimerRef.current = setTimeout(() => {
        silenceTimerRef.current = null;
        if (!isListeningRef.current || isPushToTalkRef.current) {
          return;
        }
        if (bufferRef.current.getCombined()) {
          submitNow();
        }
      }, delay);
      return;
    }

    const tentativeDelay = Math.max(
      200,
      Number(tentativeSilenceMsRef.current) || 2000
    );
    const hardDelay = Math.max(
      tentativeDelay + 200,
      Number(hardSilenceMsRef.current) || 4500
    );
    const remainingHardDelay = hardDelay - tentativeDelay;

    silenceTimerRef.current = setTimeout(() => {
      silenceTimerRef.current = null;
      if (!isListeningRef.current || isPushToTalkRef.current) {
        return;
      }
      const currentText = bufferRef.current.getCombined();
      if (!currentText) {
        return;
      }
      tentativeTextRef.current = currentText;
      onTentativeSubmitRef.current?.(currentText);

      hardSilenceTimerRef.current = setTimeout(() => {
        hardSilenceTimerRef.current = null;
        if (!isListeningRef.current || isPushToTalkRef.current) {
          return;
        }
        if (bufferRef.current.getCombined()) {
          submitNow();
        }
      }, remainingHardDelay);
    }, tentativeDelay);
  }, [clearSilenceTimer, submitNow]);

  const handleFatalOrDraftStop = useCallback(
    (code) => {
      isListeningRef.current = false;
      isPushToTalkRef.current = false;
      setIsListening(false);
      setIsPushToTalkActive(false);
      setIsSpeechActive(false);

      const draft = bufferRef.current.snapshot();
      syncTranscriptState();

      if (draft) {
        setPendingDraft(draft);
        setMicError(null);
        updateMicStatus("draft_saved");
      } else {
        setPendingDraft("");
        setMicError(
          ERROR_MESSAGES[code] || `Speech recognition error: ${code}`
        );
        updateMicStatus("error");
      }
    },
    [syncTranscriptState, updateMicStatus]
  );

  const startRecognition = useCallback(
    ({ preserveDraft = true } = {}) => {
      clearAutoArmTimer();
      clearRetryTimer();

      const recognition = recognitionRef.current;
      if (!recognition) {
        setIsSupported(false);
        updateMicStatus("unsupported");
        return false;
      }

      if (!preserveDraft) {
        bufferRef.current.clear();
        syncTranscriptState();
      }

      setPendingDraft("");
      setMicError(null);
      pausedForInterviewerRef.current = false;
      suppressNextEndRef.current = false;

      applyPhrases(recognition);

      isListeningRef.current = true;
      setIsListening(true);
      updateMicStatus("listening");

      try {
        recognition.start();
        return true;
      } catch (err) {
        if (err?.name === "InvalidStateError") {
          return true;
        }
        isListeningRef.current = false;
        setIsListening(false);
        handleFatalOrDraftStop("audio-capture");
        return false;
      }
    },
    [
      applyPhrases,
      clearAutoArmTimer,
      clearRetryTimer,
      handleFatalOrDraftStop,
      syncTranscriptState,
      updateMicStatus,
    ]
  );

  const resumeListening = useCallback(() => {
    retryCountRef.current = 0;
    if (isMutedRef.current) {
      isMutedRef.current = false;
      setIsMuted(false);
    }
    return startRecognition({ preserveDraft: true });
  }, [startRecognition]);

  const discardDraft = useCallback(() => {
    clearSilenceTimer();
    clearRetryTimer();
    retryCountRef.current = 0;
    bufferRef.current.clear();
    setTranscript("");
    setInterimTranscript("");
    setPendingDraft("");
    setMicError(null);
    updateMicStatus(isMutedRef.current ? "muted" : "idle");
  }, [clearRetryTimer, clearSilenceTimer, updateMicStatus]);

  const toggleMute = useCallback(() => {
    const nextMuted = !isMutedRef.current;
    isMutedRef.current = nextMuted;
    setIsMuted(nextMuted);

    if (nextMuted) {
      clearAutoArmTimer();
      clearRetryTimer();
      clearSilenceTimer();
      isListeningRef.current = false;
      isPushToTalkRef.current = false;
      setIsListening(false);
      setIsPushToTalkActive(false);
      setIsSpeechActive(false);
      abortRecognitionCleanly();
      if (micStatusRef.current !== "draft_saved") {
        updateMicStatus("muted");
      }
    } else if (micStatusRef.current === "muted") {
      updateMicStatus("idle");
    }
  }, [
    abortRecognitionCleanly,
    clearAutoArmTimer,
    clearRetryTimer,
    clearSilenceTimer,
    updateMicStatus,
  ]);

  // Initialize SpeechRecognition instance once on mount.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setIsSupported(false);
      updateMicStatus("unsupported");
      return undefined;
    }

    setIsSupported(true);
    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";

    recognition.onspeechstart = () => {
      setIsSpeechActive(true);
      triggerBargeInIfNeeded();
    };

    recognition.onspeechend = () => {
      setIsSpeechActive(false);
    };

    recognition.onresult = (event) => {
      retryCountRef.current = 0;
      if (micStatusRef.current === "reconnecting") {
        updateMicStatus("listening");
      }

      let sessionFinal = "";
      let sessionInterim = "";

      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        const piece = result?.[0]?.transcript || "";
        if (result.isFinal) {
          sessionFinal = joinTranscriptParts(sessionFinal, piece);
        } else {
          sessionInterim = joinTranscriptParts(sessionInterim, piece);
        }
      }

      bufferRef.current.setSession(sessionFinal, sessionInterim);
      syncTranscriptState();

      const combined = bufferRef.current.getCombined();
      if (
        tentativeTextRef.current !== null &&
        combined !== tentativeTextRef.current
      ) {
        tentativeTextRef.current = null;
        clearSilenceTimer();
        onCancelTentativeRef.current?.();
      }

      if (combined) {
        setIsSpeechActive(true);
        triggerBargeInIfNeeded();
        if (isListeningRef.current && !isPushToTalkRef.current) {
          scheduleAutoSubmit();
        }
      }
    };

    recognition.onend = () => {
      setIsSpeechActive(false);

      if (suppressNextEndRef.current) {
        suppressNextEndRef.current = false;
        return;
      }

      if (isListeningRef.current) {
        bufferRef.current.snapshot();
        syncTranscriptState();
        applyPhrases(recognition);
        try {
          recognition.start();
        } catch {
          isListeningRef.current = false;
          isPushToTalkRef.current = false;
          setIsListening(false);
          setIsPushToTalkActive(false);
          updateMicStatus("idle");
        }
        return;
      }

      setIsListening(false);
      setIsPushToTalkActive(false);
    };

    recognition.onerror = (event) => {
      const code = event?.error || "unknown";

      if (
        code === "aborted" &&
        (pausedForInterviewerRef.current ||
          suppressNextEndRef.current ||
          !isListeningRef.current)
      ) {
        return;
      }

      const kind = classifyRecognitionError(code);

      if (kind === "ignore") {
        return;
      }

      if (kind === "phrases_unsupported") {
        phrasesSupportedRef.current = false;
        try {
          recognition.phrases = [];
        } catch {
          // Ignore if browser disallows clearing phrases.
        }
        if (isListeningRef.current) {
          suppressNextEndRef.current = true;
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (isListeningRef.current || !isMutedRef.current) {
              startRecognition({ preserveDraft: true });
            }
          }, 0);
        }
        return;
      }

      // Preserve any in-flight speech before handling transient or hard error.
      bufferRef.current.snapshot();
      syncTranscriptState();
      clearSilenceTimer();
      setIsSpeechActive(false);
      suppressNextEndRef.current = true;

      if (
        kind === "transient" &&
        retryCountRef.current < RETRY_BACKOFF_MS.length
      ) {
        const delay = RETRY_BACKOFF_MS[retryCountRef.current];
        retryCountRef.current += 1;
        isListeningRef.current = false;
        setIsListening(false);
        setMicError(null);
        updateMicStatus("reconnecting");

        clearRetryTimer();
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (
            isSessionActiveRef.current &&
            !isMutedRef.current &&
            (!isInterviewerSpeakingRef.current || headphonesModeRef.current) &&
            !isInterviewerThinkingRef.current
          ) {
            startRecognition({ preserveDraft: true });
          }
        }, delay);
        return;
      }

      handleFatalOrDraftStop(code);
    };

    recognitionRef.current = recognition;

    return () => {
      clearAutoArmTimer();
      clearRetryTimer();
      clearSilenceTimer();
      isListeningRef.current = false;
      isPushToTalkRef.current = false;
      suppressNextEndRef.current = true;
      try {
        recognition.abort();
      } catch {
        // Ignore cleanup errors.
      }
      recognitionRef.current = null;
    };
  }, [
    applyPhrases,
    clearAutoArmTimer,
    clearRetryTimer,
    clearSilenceTimer,
    handleFatalOrDraftStop,
    scheduleAutoSubmit,
    startRecognition,
    syncTranscriptState,
    triggerBargeInIfNeeded,
    updateMicStatus,
  ]);

  // Auto-armed turn-taking & echo-safe interviewer pause.
  useEffect(() => {
    if (!isSupported) {
      updateMicStatus("unsupported");
      return undefined;
    }

    if (!isSessionActive) {
      clearAutoArmTimer();
      clearRetryTimer();
      clearSilenceTimer();
      if (isListeningRef.current) {
        isListeningRef.current = false;
        setIsListening(false);
        setIsSpeechActive(false);
        abortRecognitionCleanly();
      }
      if (
        micStatus !== "draft_saved" &&
        micStatus !== "error" &&
        micStatus !== "idle"
      ) {
        updateMicStatus("idle");
      }
      return undefined;
    }

    if (isMuted && !isPushToTalkRef.current) {
      clearAutoArmTimer();
      clearRetryTimer();
      clearSilenceTimer();
      if (isListeningRef.current) {
        isListeningRef.current = false;
        setIsListening(false);
        setIsSpeechActive(false);
        abortRecognitionCleanly();
      }
      if (micStatus !== "draft_saved" && micStatus !== "muted") {
        updateMicStatus("muted");
      }
      return undefined;
    }

    if (isInterviewerSpeaking && !headphonesMode) {
      clearAutoArmTimer();
      clearRetryTimer();
      clearSilenceTimer();
      pausedForInterviewerRef.current = true;

      // Preserve any in-flight speech without firing onSubmit.
      bufferRef.current.snapshot();
      syncTranscriptState();

      if (isListeningRef.current) {
        isListeningRef.current = false;
        setIsListening(false);
        setIsSpeechActive(false);
        abortRecognitionCleanly();
      }

      if (
        micStatus !== "draft_saved" &&
        micStatus !== "paused_for_interviewer"
      ) {
        updateMicStatus("paused_for_interviewer");
      }
      return undefined;
    }

    if (isInterviewerThinking) {
      clearAutoArmTimer();
      clearRetryTimer();
      clearSilenceTimer();
      if (isListeningRef.current) {
        isListeningRef.current = false;
        setIsListening(false);
        setIsSpeechActive(false);
        abortRecognitionCleanly();
      }
      if (
        micStatus !== "draft_saved" &&
        micStatus !== "error" &&
        micStatus !== "idle"
      ) {
        updateMicStatus("idle");
      }
      return undefined;
    }

    // Hands-free auto-arm when idle/paused and no draft/error/retry is pending.
    if (
      !isMuted &&
      micStatus !== "draft_saved" &&
      micStatus !== "error" &&
      micStatus !== "reconnecting" &&
      !isListeningRef.current &&
      autoArmTimerRef.current === null
    ) {
      autoArmTimerRef.current = setTimeout(() => {
        autoArmTimerRef.current = null;
        if (
          isSessionActiveRef.current &&
          !isMutedRef.current &&
          (!isInterviewerSpeakingRef.current || headphonesModeRef.current) &&
          !isInterviewerThinkingRef.current &&
          micStatusRef.current !== "draft_saved" &&
          micStatusRef.current !== "error" &&
          !isListeningRef.current
        ) {
          startRecognition({ preserveDraft: true });
        }
      }, AUTO_ARM_COOLDOWN_MS);
    }

    return () => {
      clearAutoArmTimer();
    };
  }, [
    abortRecognitionCleanly,
    clearAutoArmTimer,
    clearRetryTimer,
    clearSilenceTimer,
    headphonesMode,
    isInterviewerSpeaking,
    isInterviewerThinking,
    isMuted,
    isSessionActive,
    isSupported,
    micStatus,
    startRecognition,
    syncTranscriptState,
    updateMicStatus,
  ]);

  // Spacebar shortcut: instant submit when unmuted with speech; Push-to-Talk when muted.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const handleKeyDown = (event) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableElement(document.activeElement)) return;
      if (!recognitionRef.current) return;

      if (!isMutedRef.current) {
        if (
          isInterviewerSpeakingRef.current ||
          isInterviewerThinkingRef.current
        ) {
          event.preventDefault();
          onBargeInRef.current?.();
          startRecognition({ preserveDraft: true });
          return;
        }
        if (bufferRef.current.getCombined()) {
          event.preventDefault();
          submitNow();
        }
        return;
      }

      event.preventDefault();
      isPushToTalkRef.current = true;
      setIsPushToTalkActive(true);
      clearSilenceTimer();
      triggerBargeInIfNeeded();
      startRecognition({ preserveDraft: true });
    };

    const finishPushToTalk = () => {
      if (!isPushToTalkRef.current) return;
      isPushToTalkRef.current = false;
      setIsPushToTalkActive(false);
      submitNow();
      if (isMutedRef.current) {
        updateMicStatus("muted");
      }
    };

    const handleKeyUp = (event) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (!isPushToTalkRef.current) return;
      event.preventDefault();
      finishPushToTalk();
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", finishPushToTalk);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", finishPushToTalk);
    };
  }, [
    clearSilenceTimer,
    startRecognition,
    submitNow,
    triggerBargeInIfNeeded,
    updateMicStatus,
  ]);

  return {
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
  };
}

export default useVoiceCapture;
