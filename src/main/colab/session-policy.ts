// The numbers the session engine paces itself by, and the small pure decisions built on them.
// Sources: docs/colab-remote-training-spike.md (measured) and docs/colab-limits-and-policy.md.
import type { ColabSettings, ColabTier } from '../types/colab'

/** runtimes-in-use: the account already runs as many runtimes as Colab allows, none of them ours. */
export type RefusalKind = 'quota' | 'capacity' | 'rate-limit' | 'runtimes-in-use'

export interface EngineTimings {
  /** Wait after Colab refuses a GPU. Google gives no interval; 15 minutes apart worked in our tests. */
  refusalRetryMs: number
  /** Longest wait between attempts while a rate limit keeps doubling the delay. */
  rateLimitMaxRetryMs: number
  /** At most this many runtime creations per window, so the app can never loop create/delete. */
  createWindowMs: number
  maxCreatesPerWindow: number
  logPollMs: number
  exitCheckMs: number
  sidecarPollMs: number
  checkpointMirrorMs: number
  kernelCheckMs: number
  progressPersistMs: number
  /** How long a ready runtime waits for the next queued job when keep-warm is 0. */
  releaseGraceMs: number
  /** How long a training found running after an app restart waits for its job to come back. */
  reattachGraceMs: number
  warmHealthCheckMs: number
  /**
   * Waits before looking again for a runtime of ours that could not be reached or deleted
   * (offline at startup, a failed release). The last step repeats.
   */
  leftoverRetryMs: number[]
  /** Warn this long before Colab's maximum session length. */
  sessionWarnMs: number
  /** A new job does not start on a runtime with less than this left; it gets a fresh one. */
  minRemainingForNewJobMs: number
  cancelGraceMs: number
  reconnectBackoffMs: number[]
  /** Give up on an operation after this many failures while Colab says the runtime is fine. */
  maxRemoteRetries: number
  maxFollowFailures: number
  maxJobRestarts: number
}

export const DEFAULT_ENGINE_TIMINGS: EngineTimings = {
  refusalRetryMs: 15 * 60_000,
  rateLimitMaxRetryMs: 60 * 60_000,
  createWindowMs: 15 * 60_000,
  maxCreatesPerWindow: 3,
  logPollMs: 2_000,
  exitCheckMs: 10_000,
  sidecarPollMs: 10_000,
  checkpointMirrorMs: 5 * 60_000,
  kernelCheckMs: 30_000,
  progressPersistMs: 15_000,
  releaseGraceMs: 30_000,
  reattachGraceMs: 5 * 60_000,
  warmHealthCheckMs: 60_000,
  leftoverRetryMs: [60_000, 2 * 60_000, 5 * 60_000],
  sessionWarnMs: 30 * 60_000,
  minRemainingForNewJobMs: 90 * 60_000,
  cancelGraceMs: 30_000,
  reconnectBackoffMs: [2_000, 4_000, 8_000, 15_000, 30_000],
  maxRemoteRetries: 5,
  maxFollowFailures: 12,
  maxJobRestarts: 3
}

/**
 * Keep-warm minutes forced for free accounts, or null to use the user's setting.
 * Decided: "careful defaults for free accounts" - a free GPU is released as soon as the
 * queue is empty, whatever keepWarmMinutes says (docs/colab-limits-and-policy.md: holding
 * an idle free GPU is hard to defend). Queued jobs still share one runtime.
 */
export const FREE_TIER_KEEP_WARM_MINUTES: number | null = 0

/**
 * How many minutes an idle runtime is kept after the last job, for this account.
 * An unknown tier counts as free: a paid account without units is treated as free by Colab,
 * and the plan may simply not have been read yet. With Colab training turned off no job can
 * follow, so nothing is kept (settings without `enabled` count as turned on).
 */
export function effectiveKeepWarmMinutes(
  settings: Pick<ColabSettings, 'keepWarmMinutes'> & Partial<Pick<ColabSettings, 'enabled'>>,
  tier: ColabTier,
  freeTierOverride: number | null = FREE_TIER_KEEP_WARM_MINUTES
): number {
  if (settings.enabled === false) {
    return 0
  }
  const chosen = Number.isFinite(settings.keepWarmMinutes) ? Math.max(0, settings.keepWarmMinutes) : 0
  const paid = tier === 'pro' || tier === 'pro_plus'
  if (!paid && freeTierOverride !== null) {
    return Math.min(chosen, Math.max(0, freeTierOverride))
  }
  return chosen
}

/** Milliseconds until the next GPU request after the attempt-th refusal in a row (1-based). */
export function refusalRetryDelayMs(kind: RefusalKind, attempt: number, timings: Pick<EngineTimings, 'refusalRetryMs' | 'rateLimitMaxRetryMs'>): number {
  if (kind !== 'rate-limit') {
    return timings.refusalRetryMs
  }
  // Google asks for exponential backoff on a rate limit; never faster than a normal refusal.
  const doubled = timings.refusalRetryMs * 2 ** Math.max(0, attempt - 1)
  return Math.min(Math.max(timings.refusalRetryMs, doubled), Math.max(timings.refusalRetryMs, timings.rateLimitMaxRetryMs))
}

/** When the next creation may be sent so that no more than maxCreates fall in one window. */
export function nextCreateAllowedAt(createTimes: number[], now: number, timings: Pick<EngineTimings, 'createWindowMs' | 'maxCreatesPerWindow'>): number {
  const recent = createTimes.filter((time) => now - time < timings.createWindowMs).sort((a, b) => a - b)
  if (recent.length < timings.maxCreatesPerWindow) {
    return now
  }
  return recent[recent.length - timings.maxCreatesPerWindow] + timings.createWindowMs
}
