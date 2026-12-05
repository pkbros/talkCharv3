/**
 * Shared singleton Web AudioContext manager.
 *
 * Keeping a single AudioContext across the app avoids hitting browser
 * per-origin AudioContext limits and ensures user-gesture unlock persists
 * across hook mounts and turn transitions.
 */

let sharedAudioContext = null;

/**
 * Lazily create or return the shared AudioContext singleton.
 * Re-creates the context if the previous one was closed.
 * Returns null in SSR/Node or environments without Web Audio API.
 *
 * @returns {AudioContext|null}
 */
export function getSharedAudioContext() {
  if (typeof window === "undefined") {
    return null;
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    return null;
  }

  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new AudioCtx();
  }

  return sharedAudioContext;
}

/**
 * Synchronously create and resume the shared AudioContext inside a user gesture.
 * Never throws; returns the AudioContext or null if unavailable.
 *
 * @returns {AudioContext|null}
 */
export function unlockSharedAudioContext() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) {
      return null;
    }

    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      Promise.resolve(ctx.resume()).catch(() => {});
    }

    return ctx;
  } catch {
    return null;
  }
}
