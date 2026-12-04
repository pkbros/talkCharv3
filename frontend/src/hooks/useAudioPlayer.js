import { useCallback, useEffect, useRef, useState } from "react";
import { resolveViseme } from "../avatar/visemeMap.js";

export const LOOKAHEAD_MS = 50;

/**
 * Decode base64-encoded PCM audio into a normalized Float32Array.
 * Supports float32 PCM directly and falls back to int16 PCM when
 * byte alignment or sample magnitudes indicate 16-bit integer samples.
 *
 * @param {string} audioBase64
 * @returns {Float32Array}
 */
export function decodeAudioData(audioBase64) {
  if (!audioBase64 || typeof audioBase64 !== "string") {
    return new Float32Array(0);
  }

  const binaryString = atob(audioBase64);
  const byteArray = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    byteArray[i] = binaryString.charCodeAt(i);
  }

  const alignedBuffer = byteArray.buffer.slice(
    byteArray.byteOffset,
    byteArray.byteOffset + byteArray.byteLength
  );

  if (alignedBuffer.byteLength === 0) {
    return new Float32Array(0);
  }

  const convertInt16 = () => {
    const int16Array = new Int16Array(alignedBuffer);
    const converted = new Float32Array(int16Array.length);
    for (let i = 0; i < int16Array.length; i++) {
      converted[i] = int16Array[i] / 32768.0;
    }
    return converted;
  };

  if (alignedBuffer.byteLength % 4 !== 0 && alignedBuffer.byteLength % 2 === 0) {
    return convertInt16();
  }

  const floatArray = new Float32Array(alignedBuffer);
  const sampleCount = floatArray.length;
  const stride = Math.max(1, Math.floor(sampleCount / 64));

  for (let i = 0; i < sampleCount; i += stride) {
    const sample = floatArray[i];
    if (!Number.isFinite(sample) || Math.abs(sample) > 1.5) {
      return convertInt16();
    }
  }

  return floatArray;
}

/**
 * Headless Web Audio lookahead scheduler hook with synchronized
 * caption, emotion, pose, phoneme, and viseme state.
 */
export function useAudioPlayer() {
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [currentCaption, setCurrentCaption] = useState("");
  const [viseme, setViseme] = useState("sil");
  const [emotion, setEmotion] = useState("neutral");
  const [pose, setPose] = useState("idle");
  const [phoneme, setPhoneme] = useState("");

  const queueRef = useRef([]);
  const isPlayingRef = useRef(false);
  const audioCtxRef = useRef(null);
  const activeSourceRef = useRef(null);
  const timeoutIdsRef = useRef([]);
  const playbackEpochRef = useRef(0);

  const clearScheduledTimeouts = useCallback(() => {
    timeoutIdsRef.current.forEach((id) => clearTimeout(id));
    timeoutIdsRef.current = [];
  }, []);

  const getOrCreateAudioContext = useCallback(() => {
    if (typeof window === "undefined") return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
      audioCtxRef.current = new AudioCtx();
    }
    return audioCtxRef.current;
  }, []);

  const warmUpAudio = useCallback(() => {
    const ctx = getOrCreateAudioContext();
    if (ctx && ctx.state === "suspended") {
      return ctx.resume().catch(() => {});
    }
    return Promise.resolve();
  }, [getOrCreateAudioContext]);

  const clearCaption = useCallback(() => {
    setCurrentCaption("");
  }, []);

  const stopActiveSource = useCallback(() => {
    if (activeSourceRef.current) {
      try {
        activeSourceRef.current.onended = null;
        activeSourceRef.current.stop();
      } catch {
        // Ignore if source has not started or already stopped.
      }
      activeSourceRef.current = null;
    }
  }, []);

  const stopImmediately = useCallback(() => {
    playbackEpochRef.current += 1;
    clearScheduledTimeouts();
    stopActiveSource();
    queueRef.current = [];
    isPlayingRef.current = false;

    setIsSpeaking(false);
    setViseme("sil");
    setEmotion("neutral");
    setPose("idle");
    setPhoneme("");
    setCurrentCaption("");
  }, [clearScheduledTimeouts, stopActiveSource]);

  const playNext = useCallback(async () => {
    const epoch = playbackEpochRef.current;

    if (queueRef.current.length === 0) {
      isPlayingRef.current = false;
      activeSourceRef.current = null;
      setIsSpeaking(false);
      setViseme("sil");
      setPose("idle");
      setEmotion("neutral");
      setPhoneme("");
      return;
    }

    const item = queueRef.current.shift();
    if (!item || !item.audio_base64) {
      if (item?.text) {
        setCurrentCaption(item.text);
      }
      playNext();
      return;
    }

    isPlayingRef.current = true;

    try {
      const audioCtx = getOrCreateAudioContext();
      if (!audioCtx) {
        throw new Error("Web Audio API is unavailable in this environment.");
      }

      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      if (epoch !== playbackEpochRef.current) {
        return;
      }

      const floatArray = decodeAudioData(item.audio_base64);
      if (floatArray.length === 0) {
        playNext();
        return;
      }

      const sampleRate = item.sample_rate || 44100;
      const audioBuffer = audioCtx.createBuffer(1, floatArray.length, sampleRate);
      audioBuffer.copyToChannel(floatArray, 0);

      stopActiveSource();
      clearScheduledTimeouts();

      const source = audioCtx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(audioCtx.destination);
      activeSourceRef.current = source;

      const startAt = audioCtx.currentTime + LOOKAHEAD_MS / 1000;
      setIsSpeaking(true);

      const metaId = setTimeout(() => {
        if (epoch !== playbackEpochRef.current) return;
        setCurrentCaption(item.text || "");
        setEmotion(item.emotion || "neutral");
        setPose(item.pose || "idle");
      }, LOOKAHEAD_MS);
      timeoutIdsRef.current.push(metaId);

      if (Array.isArray(item.phonemes)) {
        item.phonemes.forEach((ph) => {
          if (!ph || !ph.phoneme) return;

          const startDelay = Math.max(0, LOOKAHEAD_MS + ph.start * 1000);
          const endDelay = Math.max(startDelay, LOOKAHEAD_MS + ph.end * 1000);

          const startId = setTimeout(() => {
            if (epoch !== playbackEpochRef.current) return;
            setPhoneme(ph.phoneme);
            setViseme(resolveViseme(ph.phoneme));
          }, startDelay);

          const endId = setTimeout(() => {
            if (epoch !== playbackEpochRef.current) return;
            setPhoneme("");
            setViseme("sil");
          }, endDelay);

          timeoutIdsRef.current.push(startId, endId);
        });
      }

      source.onended = () => {
        if (activeSourceRef.current === source) {
          activeSourceRef.current = null;
        }
        if (epoch !== playbackEpochRef.current) {
          return;
        }
        clearScheduledTimeouts();
        playNext();
      };

      source.start(startAt);
    } catch (err) {
      console.error("Audio play error:", err);
      if (epoch === playbackEpochRef.current) {
        clearScheduledTimeouts();
        playNext();
      }
    }
  }, [clearScheduledTimeouts, getOrCreateAudioContext, stopActiveSource]);

  const enqueueSentence = useCallback(
    (item) => {
      if (!item) return;
      if (!item.audio_base64) {
        if (item.text && !isPlayingRef.current) {
          setCurrentCaption(item.text);
        }
        return;
      }
      queueRef.current.push(item);
      if (!isPlayingRef.current) {
        playNext();
      }
    },
    [playNext]
  );

  // Initialize AudioContext and warm up on first user gesture.
  useEffect(() => {
    getOrCreateAudioContext();

    const handleWarmUp = () => {
      warmUpAudio();
    };

    window.addEventListener("click", handleWarmUp, { once: true });
    window.addEventListener("keydown", handleWarmUp, { once: true });

    return () => {
      window.removeEventListener("click", handleWarmUp);
      window.removeEventListener("keydown", handleWarmUp);
      stopImmediately();
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        audioCtxRef.current.close().catch(() => {});
      }
      audioCtxRef.current = null;
    };
  }, [getOrCreateAudioContext, stopImmediately, warmUpAudio]);

  return {
    enqueueSentence,
    stopImmediately,
    warmUpAudio,
    clearCaption,
    isSpeaking,
    currentCaption,
    viseme,
    emotion,
    pose,
    phoneme,
  };
}

export default useAudioPlayer;
