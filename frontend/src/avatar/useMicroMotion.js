import { useEffect, useRef, useState } from "react";

const VISEME_MIN_HOLD_MS = 35;
const BLINK_MIN_INTERVAL_MS = 2500;
const BLINK_MAX_INTERVAL_MS = 5500;
const BLINK_CLOSE_MS = 125;
const DOUBLE_BLINK_GAP_MS = 135;
const DOUBLE_BLINK_PROBABILITY = 0.22;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function computeTargetPose(tMs, avatarState, emotion, pose) {
  const t = tMs * 0.001;
  const breath = Math.sin(t * ((2 * Math.PI) / 4.2));

  let headY = -breath * 1.1;
  let headX = Math.sin(t * 0.45) * 0.6;
  let headRotate = Math.sin(t * 0.72) * 0.7;
  let headScale = 1.0;
  let gazeX = Math.sin(t * 0.55) * 0.85;
  let gazeY = Math.cos(t * 0.42) * 0.45;

  if (avatarState === "speaking") {
    headY += Math.sin(t * 6.0) * 2.1 + Math.sin(t * 2.8) * 1.1;
    headRotate += Math.sin(t * 2.1) * 1.65;
    headX += Math.sin(t * 1.3) * 0.9;
    gazeX *= 0.65;
    gazeY *= 0.65;
  } else if (avatarState === "listening") {
    const attentiveNod = Math.pow(Math.max(0, Math.sin(t * 1.65)), 4) * 2.3;
    headY += attentiveNod;
    headRotate += -0.75 + Math.sin(t * 0.85) * 0.65;
    headScale = 1.012;
  } else if (avatarState === "thinking") {
    headY += -1.6 + Math.sin(t * 0.75) * 0.8;
    headRotate += 2.3 + Math.sin(t * 0.65) * 0.9;
    gazeX = 2.35 + Math.sin(t * 0.6) * 0.7;
    gazeY = -2.45 + Math.cos(t * 0.5) * 0.45;
  }

  if (emotion === "skeptical") {
    headRotate -= 1.4;
    gazeX -= 0.5;
  } else if (emotion === "warm" || emotion === "impressed") {
    headRotate += 0.6;
  } else if (emotion === "serious") {
    headRotate *= 0.45;
  }

  let torsoAmplitude = 1.0;

  if (pose === "thinking") {
    headRotate += 0.8;
  } else if (pose === "probing") {
    headScale = Math.max(headScale, 1.01);
  } else if (pose === "arms_crossed") {
    torsoAmplitude = 0.45;
    headRotate -= 1.2;
  } else if (pose === "chin_rest") {
    headRotate += 1.1 + Math.sin(t * 0.42) * 0.75;
    gazeX += 1.2 + Math.sin(t * 0.35) * 0.5;
    gazeY += -1.35 + Math.cos(t * 0.3) * 0.35;
  } else if (pose === "nod_lean") {
    headScale = Math.max(headScale, 1.018);
    headY += Math.pow(Math.max(0, Math.sin(t * 1.85)), 4) * 2.0;
  }

  return {
    torsoY: -breath * 1.6 * torsoAmplitude,
    torsoScaleY: 1 + breath * 0.0045 * torsoAmplitude,
    headX,
    headY,
    headRotate,
    headScale,
    gazeX: clamp(gazeX, -3.2, 3.2),
    gazeY: clamp(gazeY, -3.0, 2.4),
  };
}

/**
 * Drives always-on procedural micro-motion for InterviewerAvatar via direct
 * DOM ref transforms at 60fps (zero React re-renders per frame), while keeping
 * React state strictly for discrete eye blinks and ~35ms viseme de-flicker.
 *
 * @param {object} params
 * @param {string} [params.avatarState="listening"]
 * @param {string} [params.emotion="neutral"]
 * @param {string} [params.pose="idle"]
 * @param {string} [params.viseme="sil"]
 * @param {import("react").RefObject<SVGGElement | null>} [params.torsoRef]
 * @param {import("react").RefObject<SVGGElement | null>} [params.headRef]
 * @param {import("react").RefObject<SVGGElement | null>} [params.pupilsRef]
 * @returns {{ isBlinking: boolean, stableViseme: string }}
 */
export function useMicroMotion({
  avatarState = "listening",
  emotion = "neutral",
  pose = "idle",
  viseme = "sil",
  torsoRef,
  headRef,
  pupilsRef,
} = {}) {
  const normalizedViseme = viseme || "sil";

  const [isBlinking, setIsBlinking] = useState(false);
  const [stableViseme, setStableViseme] = useState(normalizedViseme);

  const stateRef = useRef({ avatarState, emotion, pose });
  useEffect(() => {
    stateRef.current = { avatarState, emotion, pose };
  }, [avatarState, emotion, pose]);

  const refsRef = useRef({ torsoRef, headRef, pupilsRef });
  useEffect(() => {
    refsRef.current = { torsoRef, headRef, pupilsRef };
  }, [torsoRef, headRef, pupilsRef]);

  // Procedural breathing, head rhythm, and gaze drift via 60fps requestAnimationFrame.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function"
    ) {
      return undefined;
    }

    let rafId = 0;
    let lastFrameTime = performance.now();
    const current = {
      torsoY: 0,
      torsoScaleY: 1,
      headX: 0,
      headY: 0,
      headRotate: 0,
      headScale: 1,
      gazeX: 0,
      gazeY: 0,
    };

    const tick = (now) => {
      const dt = Math.min(0.1, Math.max(0.001, (now - lastFrameTime) * 0.001));
      lastFrameTime = now;

      const {
        avatarState: curState,
        emotion: curEmotion,
        pose: curPose,
      } = stateRef.current;
      const target = computeTargetPose(now, curState, curEmotion, curPose);
      const alpha = 1 - Math.exp(-dt * 6.5);

      current.torsoY += (target.torsoY - current.torsoY) * alpha;
      current.torsoScaleY += (target.torsoScaleY - current.torsoScaleY) * alpha;
      current.headX += (target.headX - current.headX) * alpha;
      current.headY += (target.headY - current.headY) * alpha;
      current.headRotate += (target.headRotate - current.headRotate) * alpha;
      current.headScale += (target.headScale - current.headScale) * alpha;
      current.gazeX += (target.gazeX - current.gazeX) * alpha;
      current.gazeY += (target.gazeY - current.gazeY) * alpha;

      const {
        torsoRef: curTorsoRef,
        headRef: curHeadRef,
        pupilsRef: curPupilsRef,
      } = refsRef.current;

      if (curTorsoRef?.current) {
        const torsoTransform = `translate3d(0px, ${current.torsoY.toFixed(2)}px, 0) scaleY(${current.torsoScaleY.toFixed(4)})`;
        curTorsoRef.current.style.transform = torsoTransform;
        curTorsoRef.current.ownerSVGElement?.style.setProperty(
          "--ia-torso-transform",
          torsoTransform
        );
      }

      if (curHeadRef?.current) {
        curHeadRef.current.style.transform = `translate3d(${current.headX.toFixed(2)}px, ${current.headY.toFixed(2)}px, 0) rotate(${current.headRotate.toFixed(2)}deg) scale(${current.headScale.toFixed(4)})`;
      }

      if (curPupilsRef?.current) {
        curPupilsRef.current.style.transform = `translate3d(${current.gazeX.toFixed(2)}px, ${current.gazeY.toFixed(2)}px, 0)`;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  // Randomized natural eye blinks (2.5s - 5.5s, occasional double-blink).
  useEffect(() => {
    if (typeof window === "undefined") {
      return undefined;
    }

    const timers = new Set();
    let cancelled = false;

    const addTimer = (fn, ms) => {
      const id = window.setTimeout(() => {
        timers.delete(id);
        if (!cancelled) {
          fn();
        }
      }, ms);
      timers.add(id);
    };

    const scheduleNext = () => {
      const waitMs =
        BLINK_MIN_INTERVAL_MS +
        Math.random() * (BLINK_MAX_INTERVAL_MS - BLINK_MIN_INTERVAL_MS);

      addTimer(() => {
        setIsBlinking(true);
        addTimer(() => {
          setIsBlinking(false);
          if (Math.random() < DOUBLE_BLINK_PROBABILITY) {
            addTimer(() => {
              setIsBlinking(true);
              addTimer(() => {
                setIsBlinking(false);
                scheduleNext();
              }, BLINK_CLOSE_MS - 15);
            }, DOUBLE_BLINK_GAP_MS);
          } else {
            scheduleNext();
          }
        }, BLINK_CLOSE_MS);
      }, waitMs);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      timers.forEach((id) => window.clearTimeout(id));
      timers.clear();
    };
  }, []);

  // Viseme de-flicker (~35ms minimum hold).
  const lastVisemeChangeRef = useRef(0);
  const visemeTimerRef = useRef(null);
  const latestVisemeRef = useRef(normalizedViseme);

  useEffect(() => {
    latestVisemeRef.current = normalizedViseme;
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsed = now - lastVisemeChangeRef.current;
    const delay = elapsed >= VISEME_MIN_HOLD_MS ? 0 : VISEME_MIN_HOLD_MS - elapsed;

    if (visemeTimerRef.current !== null) {
      clearTimeout(visemeTimerRef.current);
    }

    visemeTimerRef.current = setTimeout(() => {
      visemeTimerRef.current = null;
      lastVisemeChangeRef.current =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      setStableViseme(latestVisemeRef.current);
    }, delay);

    return () => {
      if (visemeTimerRef.current !== null) {
        clearTimeout(visemeTimerRef.current);
        visemeTimerRef.current = null;
      }
    };
  }, [normalizedViseme]);

  return {
    isBlinking,
    stableViseme,
  };
}

export default useMicroMotion;
