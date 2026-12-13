// What NAM-BOT tells the user while Colab makes it wait or something goes wrong, and how
// Colab's errors are sorted into those situations. Texts are for someone who has never
// opened Colab: what is happening, that NAM-BOT handles it, and what (if anything) they can do.
import type { ColabGuidance, ColabGuidanceCode, ColabTier } from '../types/colab'
import { ColabApiError } from './colab-api'

/**
 * - quota: the account's own allowance is used up.
 * - capacity: Colab cannot give this account that runtime now (no machine free, or an
 *   unexplained FAILED_PRECONDITION).
 * - rate-limit: RESOURCE_EXHAUSTED; nothing was created, back off.
 * - too-many: the account already has as many runtimes as Colab allows.
 * - blocked: Google blocked the account from Colab runtimes (DENYLISTED); never retried.
 */
export type ColabProblemKind = 'quota' | 'capacity' | 'rate-limit' | 'too-many' | 'blocked' | 'not-found' | 'auth' | 'network' | 'other'

const NETWORK_CODES = ['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) {
    return null
  }
  const code: unknown = Reflect.get(error, 'code')
  if (typeof code === 'string') {
    return code
  }
  const cause: unknown = Reflect.get(error, 'cause')
  return cause === undefined || cause === error ? null : errorCode(cause)
}

/** True for failures of the user's own connection (offline, DNS, sleep/wake), not of Colab. */
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof ColabApiError) {
    return false
  }
  const code = errorCode(error)
  if (code !== null && NETWORK_CODES.includes(code)) {
    return true
  }
  return error.name === 'TypeError' && /fetch failed|network|terminated/i.test(error.message)
}

export function classifyColabError(error: unknown): ColabProblemKind {
  if (error instanceof Error && error.name === 'ColabAuthError') {
    return Reflect.get(error, 'needsReauth') === true ? 'auth' : 'network'
  }
  if (error instanceof ColabApiError) {
    const text = `${error.message} ${error.reason ?? ''}`
    if (error.status === 401 || error.status === 16) {
      return 'auth'
    }
    if (error.status === 404 || error.status === 5) {
      return 'not-found'
    }
    // Status is an HTTP status for a refused request and a gRPC code for a failed operation.
    // Google documents FAILED_PRECONDITION (9) for "no capacity, quota used up or too many
    // active runtimes" and RESOURCE_EXHAUSTED (8) for a rate limit; the words say which.
    // Error reasons Colab attaches to a refused creation: DENYLISTED, QUOTA_EXCEEDED_USAGE_TIME,
    // TOO_MANY_ACTIVE_RUNTIMES.
    if (/denylisted/i.test(text)) {
      return 'blocked'
    }
    if (/too_many_active_runtimes|too many/i.test(text)) {
      return 'too-many'
    }
    // "CreateAssignment: assign quota exhausted ... (NO_RUNTIMES)": the account's own allowance.
    if (/quota/i.test(text)) {
      return 'quota'
    }
    // "generic::resource_exhausted ... NO_RUNTIMES": Colab has no free machine of that kind.
    if (error.status === 503 || error.status === 14 || /no_runtimes|capacity|unavailable/i.test(text)) {
      return 'capacity'
    }
    if (error.status === 429 || error.status === 8 || /resource_exhausted|rate limit/i.test(text)) {
      return 'rate-limit'
    }
    if (error.status === 9 || /failed_precondition/i.test(text)) {
      return 'capacity'
    }
    return 'other'
  }
  return isNetworkError(error) ? 'network' : 'other'
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function guidance(code: ColabGuidanceCode, severity: ColabGuidance['severity'], title: string, body: string): ColabGuidance {
  return { code, severity, title, body }
}

function formatWait(minutes: number): string {
  const rounded = Math.max(1, Math.round(minutes))
  return rounded === 1 ? 'about a minute' : `about ${rounded} minutes`
}

export function quotaExhaustedGuidance(tier: ColabTier, retryInMinutes: number, fallbackToLocal: boolean): ColabGuidance {
  const paid = tier === 'pro' || tier === 'pro_plus'
  return guidance('quota-exhausted', 'warning', 'Colab is making this account wait for a GPU', [
    paid
      ? 'Google Colab is not handing this account a GPU at the moment. It can also mean the account has no compute units left, in which case Colab treats it like a free account.'
      : 'Google limits how much GPU time free Colab accounts get, and this account has reached that limit for now. Google does not say how long that lasts; it can take around an hour.',
    `NAM-BOT keeps your job in line and keeps trying: it asks again in ${formatWait(retryInMinutes)}, and deliberately no more often than that.`,
    fallbackToLocal
      ? 'You do not need to do anything. If Colab still has no GPU when your wait limit is reached, the job trains on this computer instead.'
      : 'You do not need to do anything, and you can leave NAM-BOT running in the background. To stop waiting, cancel the job or switch it to train on this computer.'
  ].join(' '))
}

export function capacityUnavailableGuidance(gpu: string, retryInMinutes: number, fallbackToLocal: boolean): ColabGuidance {
  return guidance('capacity-unavailable', 'info', `Colab has no ${gpu} GPU for this account right now`, [
    'Colab\'s GPUs are limited and not guaranteed on any plan. This is on Google\'s side and can change at any time.',
    `NAM-BOT keeps your job in line and tries again in ${formatWait(retryInMinutes)}.`,
    fallbackToLocal
      ? 'You do not need to do anything. If no GPU frees up before your wait limit, the job trains on this computer instead.'
      : 'You do not need to do anything. To stop waiting, cancel the job or switch it to train on this computer.'
  ].join(' '))
}

export function runtimesInUseGuidance(retryInMinutes: number, fallbackToLocal: boolean): ColabGuidance {
  return guidance('quota-exhausted', 'warning', 'Another Colab session is using this account\'s allowance', [
    'Colab only runs a limited number of sessions per account, and this account already has that many open. None of them was started by NAM-BOT on this computer, so NAM-BOT leaves them alone.',
    'Close Colab notebooks or sessions you no longer need (in Colab: Runtime, Manage sessions), or stop NAM-BOT training on another computer.',
    `NAM-BOT keeps your job in line and asks again in ${formatWait(retryInMinutes)}.`,
    fallbackToLocal ? 'If nothing frees up before your wait limit, the job trains on this computer instead.' : ''
  ].filter((part) => part.length > 0).join(' '))
}

export function accountBlockedGuidance(fallbackToLocal: boolean): ColabGuidance {
  return guidance('account-blocked', 'error', 'Google has blocked this account from Colab GPUs', [
    'Google refused to start a Colab runtime for this account and gave "suspected abusive activity" as the reason. According to Google\'s message this only affects Colab runtimes, not other Google products.',
    'NAM-BOT will not try again by itself.',
    fallbackToLocal
      ? 'This job trains on this computer instead.'
      : 'You can train on this computer instead.',
    'To check or appeal the block, open colab.research.google.com with this account. If Google lifts it, sign out of Google in NAM-BOT\'s Colab settings and sign in again to use Colab training again.'
  ].join(' '))
}

export function gaveUpWaitingGuidance(kind: 'quota' | 'capacity' | 'rate-limit' | 'runtimes-in-use', waitedMinutes: number, fallbackToLocal: boolean): ColabGuidance {
  const code: ColabGuidanceCode = kind === 'capacity' ? 'capacity-unavailable' : 'quota-exhausted'
  return guidance(code, fallbackToLocal ? 'warning' : 'error', 'Colab did not provide a GPU in time', [
    `NAM-BOT waited ${formatWait(waitedMinutes)} and Colab still had no GPU for this account.`,
    fallbackToLocal
      ? 'The job now trains on this computer instead, as chosen in the Colab settings.'
      : 'The job was stopped. Try again later, raise the wait limit in the Colab settings (0 waits as long as it takes), or turn on "train on this computer instead".'
  ].join(' '))
}

export function runtimeReclaimedGuidance(resumedFromEpoch: number | null, tier: ColabTier): ColabGuidance {
  return guidance('runtime-reclaimed', 'warning', 'Colab took the GPU back', [
    tier === 'free'
      ? 'Colab can stop a free GPU session at any time and without warning.'
      : 'Colab ended the GPU session before training finished.',
    resumedFromEpoch !== null && resumedFromEpoch > 0
      ? `NAM-BOT got a new GPU by itself and continues from the checkpoint it saved at epoch ${resumedFromEpoch}.`
      : 'NAM-BOT gets a new GPU by itself and starts this training again from the beginning.',
    'You do not need to do anything.'
  ].join(' '))
}

export function runtimeLostForGoodGuidance(restarts: number): ColabGuidance {
  return guidance('runtime-reclaimed', 'error', 'Colab kept taking the GPU back', [
    `Colab ended the GPU session ${restarts} times during this training, so NAM-BOT stopped trying.`,
    'This happens when Colab is very busy. Try again at a quieter time of day, shorten the training, or train on this computer.'
  ].join(' '))
}

/** whileTraining: the trainer is running on Colab, so nothing is lost while the link is down. */
export function reconnectingGuidance(whileTraining = true): ColabGuidance {
  return guidance('reconnecting', 'info', 'Reconnecting to Colab', whileTraining
    ? 'The connection to the Colab GPU dropped. Training keeps running on Colab in the meantime; NAM-BOT is reconnecting and will catch up on everything it missed. You do not need to do anything.'
    : 'The connection to the Colab GPU dropped. NAM-BOT is reconnecting and carries on where it stopped. You do not need to do anything.')
}

/** whileTraining: a trainer is running on Colab and carries on without the connection for a while. */
export function networkOfflineGuidance(whileTraining = true): ColabGuidance {
  return guidance('network-offline', 'warning', 'This computer is offline', [
    'NAM-BOT cannot reach Google right now, for example because the internet connection dropped or the computer was asleep.',
    whileTraining ? 'Training keeps running on Colab for a while without it.' : '',
    'NAM-BOT reconnects by itself as soon as the connection is back; check your internet connection if this message stays.'
  ].filter((part) => part.length > 0).join(' '))
}

export function sessionLimitGuidance(tier: ColabTier, minutesLeft: number, maxHours: number): ColabGuidance {
  return guidance('session-limit-approaching', 'warning', 'This Colab session is close to its time limit', [
    tier === 'free'
      ? `A free Colab GPU session runs for at most ${maxHours} hours, and this one has ${formatWait(minutesLeft)} left at most.`
      : tier === 'pro_plus'
        ? `A Colab Pro+ GPU session runs for up to ${maxHours} hours, and this one has ${formatWait(minutesLeft)} left at most.`
        : `Google does not publish how long a GPU session can run on this plan, so NAM-BOT plans for ${maxHours} hours; by that count this one has ${formatWait(minutesLeft)} left.`,
    'If training is still running when Colab ends it, NAM-BOT asks for a new GPU by itself and continues from its last saved checkpoint. You do not need to do anything.'
  ].join(' '))
}

export function reauthRequiredGuidance(): ColabGuidance {
  return guidance('reauth-required', 'error', 'Sign in to Google again',
    'Google no longer accepts NAM-BOT\'s saved sign-in (it expired or access was removed in your Google account). Open the Colab settings in NAM-BOT and sign in again; then start the job again.')
}

export function notSignedInGuidance(): ColabGuidance {
  return guidance('reauth-required', 'error', 'Sign in to Google first',
    'Training on Colab uses your own Google account. Open the Colab settings in NAM-BOT and sign in with Google; then start the job again.')
}

export function freeTierTipsGuidance(): ColabGuidance {
  return guidance('free-tier-tips', 'info', 'Training on a free Colab GPU',
    'NAM-BOT handles Colab for you: it waits in line for a GPU, stays connected while training and reconnects if the connection drops. Google limits free GPUs, gives priority to people working in notebooks and may stop a free session without warning; NAM-BOT then starts again by itself, but it cannot promise that a run finishes. Keep NAM-BOT open and this computer awake and online until training ends: in our tests Colab took back a GPU about 10 minutes after the connection was lost. Queue your jobs together so they share one GPU session.')
}

export function unitsUnknownGuidance(): ColabGuidance {
  return guidance('units-unknown', 'info', 'Compute units are not shown here',
    'Training on Colab uses compute units from your Colab plan for as long as the GPU is in use. Google does not let apps read your remaining balance, so check it at colab.research.google.com/signup. In our tests a T4 GPU used about 1.3 units per hour and an L4 about 2.7, so a long training can cost several units. If the units run out, Colab treats the account like a free one.')
}

/** The standing note shown while a job trains normally, by account type. */
export function trainingGuidance(tier: ColabTier): ColabGuidance | null {
  if (tier === 'free') {
    return freeTierTipsGuidance()
  }
  return tier === 'pro' || tier === 'pro_plus' ? unitsUnknownGuidance() : null
}
