import { useCallback, useEffect, useRef, useState } from "react";

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Determine whether the given DOM element is a text/form input where
 * Spacebar keystrokes must not trigger Push-to-Talk.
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
 * Web Speech API voice capture hook with continuous + interim results,
 * silence-detection auto-submit, automatic interviewer barge-in, and
 * hold-Spacebar Push-to-Talk.
 *
 * @param {object} options
 * @param {boolean} [options.isInterviewerSpeaking=false]
 * @param {(text: string) => void} [options.onSubmit]
 * @param {() => void} [options.onBargeIn]
 * @param {number} [options.autoSubmitSilenceMs=1800]
 * @param {boolean} [options.autoSubmitEnabled=true]
 */
export function useVoiceCapture({
  isInterviewerSpeaking = false,
  onSubmit,
  onBargeIn,
  autoSubmitSilenceMs = 1800,
  autoSubmitEnabled = true,
} = {}) {
  const [isSupported, setIsSupported] = useState(() => {
    if (typeof window === "undefined") return false;
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  });
  const [isListening, setIsListening] = useState(false);
  const [isPushToTalkActive, setIsPushToTalkActive] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [micError, setMicError] = useState(null);

  const recognitionRef = useRef(null);
  const isListeningRef = useRef(false);
  const isPushToTalkRef = useRef(false);
  const committedFinalRef = useRef("");
  const sessionFinalRef = useRef("");
  const interimRef = useRef("");
  const silenceTimerRef = useRef(null);
  const bargeInFiredRef = useRef(false);

  const isInterviewerSpeakingRef = useRef(isInterviewerSpeaking);
  const onSubmitRef = useRef(onSubmit);
  const onBargeInRef = useRef(onBargeIn);
  const autoSubmitSilenceMsRef = useRef(autoSubmitSilenceMs);
  const autoSubmitEnabledRef = useRef(autoSubmitEnabled);

  useEffect(() => {
    isInterviewerSpeakingRef.current = isInterviewerSpeaking;
    if (!isInterviewerSpeaking) {
      bargeInFiredRef.current = false;
    }
  }, [isInterviewerSpeaking]);

  useEffect(() => {
    onSubmitRef.current = onSubmit;
    onBargeInRef.current = onBargeIn;
    autoSubmitSilenceMsRef.current = autoSubmitSilenceMs;
    autoSubmitEnabledRef.current = autoSubmitEnabled;
  });

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
  }, []);

  const resetTranscript = useCallback(() => {
    clearSilenceTimer();
    committedFinalRef.current = "";
    sessionFinalRef.current = "";
    interimRef.current = "";
    setTranscript("");
    setInterimTranscript("");
  }, [clearSilenceTimer]);

  const triggerBargeInIfNeeded = useCallback(() => {
    if (isInterviewerSpeakingRef.current && !bargeInFiredRef.current) {
      bargeInFiredRef.current = true;
      onBargeInRef.current?.();
    }
  }, []);

  const stopListening = useCallback(
    (submitIfAny = true) => {
      clearSilenceTimer();
      isListeningRef.current = false;
      isPushToTalkRef.current = false;
      setIsListening(false);
      setIsPushToTalkActive(false);

      const recognition = recognitionRef.current;
      if (recognition) {
        try {
          recognition.stop();
        } catch {
          // Ignore if recognition is already stopped.
        }
      }

      const fullText = joinTranscriptParts(
        committedFinalRef.current,
        sessionFinalRef.current,
        interimRef.current
      );

      if (submitIfAny && fullText) {
        resetTranscript();
        onSubmitRef.current?.(fullText);
      }
    },
    [clearSilenceTimer, resetTranscript]
  );

  const scheduleAutoSubmit = useCallback(() => {
    clearSilenceTimer();
    if (!autoSubmitEnabledRef.current || isPushToTalkRef.current) {
      return;
    }
    const delay = Math.max(200, Number(autoSubmitSilenceMsRef.current) || 1800);
    silenceTimerRef.current = setTimeout(() => {
      silenceTimerRef.current = null;
      if (!isListeningRef.current || isPushToTalkRef.current) {
        return;
      }
      const accumulated = joinTranscriptParts(
        committedFinalRef.current,
        sessionFinalRef.current,
        interimRef.current
      );
      if (accumulated) {
        stopListening(true);
      }
    }, delay);
  }, [clearSilenceTimer, stopListening]);

  useEffect(() => {
    if (!autoSubmitEnabled) {
      clearSilenceTimer();
    }
  }, [autoSubmitEnabled, clearSilenceTimer]);

  const startListening = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) {
      setIsSupported(false);
      return false;
    }

    setMicError(null);
    triggerBargeInIfNeeded();

    if (isListeningRef.current) {
      return true;
    }

    resetTranscript();
    isListeningRef.current = true;
    setIsListening(true);

    try {
      recognition.start();
      return true;
    } catch (err) {
      if (err?.name === "InvalidStateError") {
        return true;
      }
      isListeningRef.current = false;
      setIsListening(false);
      setMicError(err?.message || "Failed to start microphone recognition.");
      return false;
    }
  }, [resetTranscript, triggerBargeInIfNeeded]);

  const toggleListening = useCallback(() => {
    if (isListeningRef.current) {
      stopListening(true);
    } else {
      startListening();
    }
  }, [startListening, stopListening]);

  // Initialize SpeechRecognition instance once on mount.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setIsSupported(false);
      return undefined;
    }

    setIsSupported(true);
    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";

    recognition.onspeechstart = () => {
      triggerBargeInIfNeeded();
    };

    recognition.onresult = (event) => {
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

      sessionFinalRef.current = sessionFinal;
      interimRef.current = sessionInterim;

      const combinedFinal = joinTranscriptParts(
        committedFinalRef.current,
        sessionFinal
      );
      setTranscript(combinedFinal);
      setInterimTranscript(sessionInterim);

      const hasSpeech = Boolean(joinTranscriptParts(combinedFinal, sessionInterim));
      if (hasSpeech) {
        triggerBargeInIfNeeded();
        if (isListeningRef.current) {
          scheduleAutoSubmit();
        }
      }
    };

    recognition.onend = () => {
      if (isListeningRef.current) {
        // Carry over finalized speech from the ended segment before restarting.
        committedFinalRef.current = joinTranscriptParts(
          committedFinalRef.current,
          sessionFinalRef.current
        );
        sessionFinalRef.current = "";
        interimRef.current = "";
        try {
          recognition.start();
        } catch {
          isListeningRef.current = false;
          isPushToTalkRef.current = false;
          setIsListening(false);
          setIsPushToTalkActive(false);
        }
        return;
      }

      setIsListening(false);
      setIsPushToTalkActive(false);
    };

    recognition.onerror = (event) => {
      const code = event?.error;
      if (code === "aborted" && !isListeningRef.current) {
        return;
      }
      if (code === "no-speech" && isListeningRef.current) {
        return;
      }

      const errorMessages = {
        "not-allowed": "Microphone access was denied.",
        "service-not-allowed": "Speech recognition service is not allowed.",
        "audio-capture": "No microphone was found.",
        network: "Network error during speech recognition.",
      };
      setMicError(errorMessages[code] || `Speech recognition error: ${code}`);
      clearSilenceTimer();
      isListeningRef.current = false;
      isPushToTalkRef.current = false;
      setIsListening(false);
      setIsPushToTalkActive(false);
    };

    recognitionRef.current = recognition;

    return () => {
      clearSilenceTimer();
      isListeningRef.current = false;
      isPushToTalkRef.current = false;
      try {
        recognition.abort();
      } catch {
        // Ignore cleanup errors.
      }
      recognitionRef.current = null;
    };
  }, [clearSilenceTimer, scheduleAutoSubmit, triggerBargeInIfNeeded]);

  // Hold-Spacebar Push-to-Talk listeners.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const handleKeyDown = (event) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableElement(document.activeElement)) return;
      if (!recognitionRef.current) return;

      event.preventDefault();
      isPushToTalkRef.current = true;
      setIsPushToTalkActive(true);
      clearSilenceTimer();
      startListening();
    };

    const handleKeyUp = (event) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (!isPushToTalkRef.current) return;

      event.preventDefault();
      isPushToTalkRef.current = false;
      setIsPushToTalkActive(false);
      stopListening(true);
    };

    const handleWindowBlur = () => {
      if (!isPushToTalkRef.current) return;
      isPushToTalkRef.current = false;
      setIsPushToTalkActive(false);
      stopListening(true);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [clearSilenceTimer, startListening, stopListening]);

  return {
    isSupported,
    isListening,
    isPushToTalkActive,
    transcript,
    interimTranscript,
    micError,
    startListening,
    stopListening,
    toggleListening,
    resetTranscript,
  };
}

export default useVoiceCapture;
