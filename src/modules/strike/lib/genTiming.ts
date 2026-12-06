/* Stage-level generation telemetry (SageStrike).
 *
 * "You can't optimize what you can't attribute." Every expensive stage of
 * question generation (research fetch, model completion, extractive fallback)
 * records its duration into a small ring buffer that surfaces through
 * pipelineStatus().timings, so a slow session can be attributed to a stage
 * instead of guessed at.
 *
 * Design rules (same philosophy as the embedding service):
 *   • best-effort — telemetry must never throw into the generation path;
 *   • bounded — the ring keeps a fixed number of recent samples;
 *   • verbose logging is opt-in via localStorage "sagestrike.debugTimings"="1".
 */

export interface StageTiming {
  stage: string;
  ms: number;
  at: number;
}

/** How many recent stage samples to keep. */
export const TIMINGS_LIMIT = 24;

const ring: StageTiming[] = [];

/** Millisecond clock with a Date.now fallback (older WebViews). */
export function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function debugLoggingEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("sagestrike.debugTimings") === "1";
  } catch {
    return false;
  }
}

/** Record one stage duration. Never throws. */
export function noteTiming(stage: string, ms: number): void {
  try {
    ring.push({ stage, ms: Math.round(ms), at: Date.now() });
    if (ring.length > TIMINGS_LIMIT) ring.splice(0, ring.length - TIMINGS_LIMIT);
    if (debugLoggingEnabled()) {
      console.debug(`[genTiming] ${stage}: ${Math.round(ms)}ms`);
    }
  } catch {
    /* telemetry must never break generation */
  }
}

/** Recent stage samples, oldest first. */
export function recentTimings(): StageTiming[] {
  return [...ring];
}

/** Empty the ring (e.g. between test cases or on a fresh session). */
export function clearTimings(): void {
  ring.length = 0;
}
