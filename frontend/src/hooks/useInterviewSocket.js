import { useCallback, useEffect, useRef, useState } from "react";

const DEFAULT_WS_BASE_URL = "ws://localhost:8000";
const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 8000;
const MAX_CANCELLED_TURN_IDS = 50;
const SESSION_NOT_FOUND_CODE = 4404;

/**
 * Compute capped exponential backoff delay in milliseconds.
 *
 * @param {number} attempt Zero-based reconnect attempt index.
 * @returns {number}
 */
export function computeReconnectDelay(attempt) {
  return Math.min(
    BASE_RECONNECT_DELAY_MS * Math.pow(2, attempt),
    MAX_RECONNECT_DELAY_MS
  );
}

/**
 * Create an isolated turn-tracking & TTFA state controller.
 * Exported for deterministic unit verification in Node.
 *
 * @returns {object}
 */
export function createTurnTracker() {
  let activeTurnId = null;
  let requestSentAt = null;
  const cancelledTurnIds = new Set();

  const markCancelled = (turnId) => {
    if (!turnId) return;
    if (cancelledTurnIds.has(turnId)) return;
    if (cancelledTurnIds.size >= MAX_CANCELLED_TURN_IDS) {
      const oldest = cancelledTurnIds.values().next().value;
      if (oldest !== undefined) {
        cancelledTurnIds.delete(oldest);
      }
    }
    cancelledTurnIds.add(turnId);
  };

  return {
    get activeTurnId() {
      return activeTurnId;
    },
    get requestSentAt() {
      return requestSentAt;
    },
    isCancelled(turnId) {
      return Boolean(turnId && cancelledTurnIds.has(turnId));
    },
    markRequestSent(now = performance.now()) {
      requestSentAt = now;
    },
    interrupt() {
      if (activeTurnId) {
        markCancelled(activeTurnId);
        activeTurnId = null;
      }
      requestSentAt = null;
    },
    onSentence(turnId, now = performance.now()) {
      if (turnId && cancelledTurnIds.has(turnId)) {
        return { dropped: true, ttfaMs: null };
      }
      if (turnId) {
        activeTurnId = turnId;
      }
      let ttfaMs = null;
      if (requestSentAt !== null) {
        ttfaMs = Math.max(0, Math.round(now - requestSentAt));
        requestSentAt = null;
      }
      return { dropped: false, ttfaMs };
    },
    onTurnDone(turnId) {
      if (turnId && cancelledTurnIds.has(turnId)) {
        return { dropped: true };
      }
      if (!turnId || activeTurnId === turnId) {
        activeTurnId = null;
      }
      return { dropped: false };
    },
    onTurnHold(turnId) {
      if (turnId && cancelledTurnIds.has(turnId)) {
        return { dropped: true };
      }
      if (!turnId || activeTurnId === turnId) {
        activeTurnId = null;
      }
      requestSentAt = null;
      return { dropped: false };
    },
    onTurnCommitted(turnId) {
      if (turnId && cancelledTurnIds.has(turnId)) {
        return { dropped: true };
      }
      if (turnId) {
        activeTurnId = turnId;
      }
      return { dropped: false };
    },
    reset() {
      activeTurnId = null;
      requestSentAt = null;
      cancelledTurnIds.clear();
    },
  };
}

/**
 * Manage the live interview WebSocket connection, turn cancellation,
 * exponential-backoff reconnects, and client-observed TTFA latency.
 *
 * @param {object} options
 * @param {string|null|undefined} options.sessionId
 * @param {(data: object) => void} [options.onSentence]
 * @param {(data: object) => void} [options.onTurnDone]
 * @param {(data: object) => void} [options.onStateChange]
 * @param {(message: string) => void} [options.onError]
 */
export function useInterviewSocket({
  sessionId,
  onSentence,
  onTurnDone,
  onTurnHold,
  onTurnCommitted,
  onStateChange,
  onError,
} = {}) {
  const [connectionStatus, setConnectionStatus] = useState("idle");
  const [avatarState, setAvatarState] = useState("listening");
  const [stage, setStage] = useState("intro");
  const [ttfaMs, setTtfaMs] = useState(null);
  const [lastError, setLastError] = useState(null);

  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);
  const manualCloseRef = useRef(false);
  const trackerRef = useRef(createTurnTracker());

  const onSentenceRef = useRef(onSentence);
  const onTurnDoneRef = useRef(onTurnDone);
  const onTurnHoldRef = useRef(onTurnHold);
  const onTurnCommittedRef = useRef(onTurnCommitted);
  const onStateChangeRef = useRef(onStateChange);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onSentenceRef.current = onSentence;
    onTurnDoneRef.current = onTurnDone;
    onTurnHoldRef.current = onTurnHold;
    onTurnCommittedRef.current = onTurnCommitted;
    onStateChangeRef.current = onStateChange;
    onErrorRef.current = onError;
  });

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearError = useCallback(() => {
    setLastError(null);
  }, []);

  const sendJson = useCallback((payload) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  const disconnect = useCallback(() => {
    manualCloseRef.current = true;
    clearReconnectTimer();
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close(1000, "Client disconnect");
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
    setConnectionStatus("disconnected");
  }, [clearReconnectTimer]);

  const startGreeting = useCallback(() => {
    const sent = sendJson({ type: "start_greeting" });
    if (sent) {
      trackerRef.current.markRequestSent(performance.now());
    }
    return sent;
  }, [sendJson]);

  const sendAnswer = useCallback(
    (text, { tentative = false } = {}) => {
      const trimmed = typeof text === "string" ? text.trim() : "";
      if (!trimmed) {
        return false;
      }
      const sent = sendJson({
        type: "user_answer",
        text: trimmed,
        tentative: Boolean(tentative),
      });
      if (sent) {
        trackerRef.current.markRequestSent(performance.now());
      }
      return sent;
    },
    [sendJson]
  );

  const sendInterrupt = useCallback(() => {
    trackerRef.current.interrupt();
    return sendJson({ type: "interrupt" });
  }, [sendJson]);

  const sendSilenceNudge = useCallback(
    (level) => {
      if (level !== 1 && level !== 2) {
        return false;
      }
      const sent = sendJson({ type: "silence_nudge", level });
      if (sent) {
        trackerRef.current.markRequestSent(performance.now());
      }
      return sent;
    },
    [sendJson]
  );

  useEffect(() => {
    clearReconnectTimer();
    reconnectAttemptRef.current = 0;
    trackerRef.current.reset();

    if (!sessionId) {
      manualCloseRef.current = true;
      if (wsRef.current) {
        try {
          wsRef.current.close(1000, "No active session");
        } catch {
          // Ignore close errors.
        }
        wsRef.current = null;
      }
      setConnectionStatus("idle");
      return undefined;
    }

    let disposed = false;
    manualCloseRef.current = false;

    const rawBase =
      (import.meta.env && import.meta.env.VITE_WS_BASE_URL) ||
      DEFAULT_WS_BASE_URL;
    const wsBase = rawBase.replace(/\/+$/, "");
    const wsUrl = `${wsBase}/ws/interview/${encodeURIComponent(sessionId)}`;

    const connect = () => {
      if (disposed || manualCloseRef.current) {
        return;
      }

      setConnectionStatus(
        reconnectAttemptRef.current > 0 ? "reconnecting" : "connecting"
      );

      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        const msg = err?.message || "Failed to open interview WebSocket.";
        setLastError(msg);
        onErrorRef.current?.(msg);
        setConnectionStatus("disconnected");
        return;
      }

      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return;
        reconnectAttemptRef.current = 0;
        setConnectionStatus("connected");
      };

      ws.onmessage = (event) => {
        if (disposed || wsRef.current !== ws) return;
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!data || typeof data.type !== "string") {
          return;
        }

        switch (data.type) {
          case "state": {
            if (data.state) setAvatarState(data.state);
            if (data.stage) setStage(data.stage);
            onStateChangeRef.current?.(data);
            break;
          }
          case "sentence": {
            const result = trackerRef.current.onSentence(
              data.turn_id,
              performance.now()
            );
            if (result.dropped) return;
            if (result.ttfaMs !== null) {
              setTtfaMs(result.ttfaMs);
            }
            onSentenceRef.current?.(data);
            break;
          }
          case "turn_done": {
            const result = trackerRef.current.onTurnDone(data.turn_id);
            if (result.dropped) return;
            if (data.stage) setStage(data.stage);
            onTurnDoneRef.current?.(data);
            break;
          }
          case "turn_hold": {
            const result = trackerRef.current.onTurnHold(data.turn_id);
            if (result.dropped) return;
            onTurnHoldRef.current?.(data);
            break;
          }
          case "turn_committed": {
            const result = trackerRef.current.onTurnCommitted(data.turn_id);
            if (result.dropped) return;
            onTurnCommittedRef.current?.(data);
            break;
          }
          case "error": {
            const message = data.message || "Interview server error.";
            setLastError(message);
            onErrorRef.current?.(message);
            break;
          }
          default:
            break;
        }
      };

      ws.onerror = () => {
        // Browsers follow onerror with onclose; reconnect/error handling happens there.
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (disposed || manualCloseRef.current) {
          return;
        }
        if (event && event.code === SESSION_NOT_FOUND_CODE) {
          const message =
            event.reason || "Interview session not found or expired.";
          setLastError(message);
          onErrorRef.current?.(message);
          setConnectionStatus("disconnected");
          return;
        }
        if (reconnectAttemptRef.current < MAX_RECONNECT_ATTEMPTS) {
          const delay = computeReconnectDelay(reconnectAttemptRef.current);
          reconnectAttemptRef.current += 1;
          setConnectionStatus("reconnecting");
          reconnectTimerRef.current = setTimeout(connect, delay);
          return;
        }
        const message = "Interview connection lost after reconnect attempts.";
        setLastError(message);
        onErrorRef.current?.(message);
        setConnectionStatus("disconnected");
      };
    };

    connect();

    return () => {
      disposed = true;
      clearReconnectTimer();
      const activeWs = wsRef.current;
      wsRef.current = null;
      if (activeWs) {
        try {
          activeWs.close(1000, "Component cleanup");
        } catch {
          // Ignore close errors.
        }
      }
    };
  }, [sessionId, clearReconnectTimer]);

  return {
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
  };
}

export default useInterviewSocket;
