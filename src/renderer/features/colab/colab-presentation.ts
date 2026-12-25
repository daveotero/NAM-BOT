import { colabGpuOrder } from '../../../shared/colab-gpu'
import { effectiveColabLimit } from '../../../main/types/colab'
import { assignedGpus, colabSessions, combinedRate } from './colab-sessions'

import type { DiagnosticSummary } from '../../components/DiagnosticSummaryCard'
import type {
  ColabAuthState,
  ColabGpuOption,
  ColabGuidance,
  ColabSessionPhase,
  ColabSessionStatus,
  ColabSettings,
  ColabTier
} from '../../state/colab-api'

export const BOTH_TRAINING_HINT = 'Each job runs once on the next available device: this computer or a Colab GPU. Separate jobs can run in parallel. NAM-BOT uploads audio for Colab jobs to Google and may use paid compute units.'

export type ColabTone = 'info' | 'active' | 'ready' | 'error' | 'muted'

/** What a Colab phase is called everywhere it is shown. */
export function getColabPhaseLabel(phase: ColabSessionPhase): string {
  switch (phase) {
    case 'idle': return 'Idle'
    case 'requesting-runtime': return 'Requesting a GPU'
    case 'waiting-for-capacity': return 'Waiting for a GPU'
    case 'starting-runtime': return 'Starting the GPU'
    case 'preparing': return 'Preparing'
    case 'training': return 'Training'
    case 'reconnecting': return 'Reconnecting'
    case 'downloading': return 'Downloading results'
    case 'keeping-warm': return 'GPU ready'
    case 'releasing': return 'Releasing the GPU'
    case 'error': return 'Needs attention'
  }
}

/** The sentence used when the main process sent a phase without its own message. */
export function getColabPhaseSentence(phase: ColabSessionPhase): string {
  switch (phase) {
    case 'idle': return 'No Google GPU is in use.'
    case 'requesting-runtime': return 'Asking Google for a GPU.'
    case 'waiting-for-capacity': return 'Google has no GPU free right now. NAM-BOT keeps trying.'
    case 'starting-runtime': return 'Google assigned a GPU. Starting it.'
    case 'preparing': return 'Installing Neural Amp Modeler and uploading your audio.'
    case 'training': return 'Training on the Google GPU.'
    case 'reconnecting': return 'The connection to Google dropped. Reconnecting; training continues on the GPU.'
    case 'downloading': return 'Training finished. Downloading the model and reports.'
    case 'keeping-warm': return 'The Google GPU is kept ready for your next job.'
    case 'releasing': return 'Giving the Google GPU back.'
    case 'error': return 'Google Colab reported a problem.'
  }
}

export function getColabStatusMessage(status: ColabSessionStatus): string {
  const message = status.message.trim()
  return message.length > 0 ? message : getColabPhaseSentence(status.phase)
}

/** Only omit plain phase announcements. A recovery or progress detail can arrive in any phase. */
export function getColabStatusDetail(phase: ColabSessionPhase, message: string, gpu?: string | null): string | null {
  const announcement = message.trim().replace(/\.$/, '').toLowerCase()
  if (phase === 'training') {
    if (/^training(?: on (?:google )?colab)?$/.test(announcement)) return null
    if (/^training on (?:a |the )?(?:google |google colab |colab )(?:[\w-]+ )?gpu$/.test(announcement)) return null
    if (gpu && announcement === `training on the colab ${gpu.toLowerCase()} gpu`) return null
  }
  if (phase === 'starting-runtime' && gpu) {
    if (message === `Colab assigned a ${gpu} GPU; starting it.`) return null
    if (message === `Using the ready ${gpu} GPU.`) return 'Reusing the previous session.'
  }
  return message
}

export function getColabPhaseTone(phase: ColabSessionPhase): ColabTone {
  switch (phase) {
    case 'idle': return 'muted'
    case 'training':
    case 'keeping-warm': return 'ready'
    case 'error': return 'error'
    case 'requesting-runtime':
    case 'waiting-for-capacity':
    case 'starting-runtime':
    case 'preparing':
    case 'reconnecting':
    case 'downloading':
    case 'releasing': return 'active'
  }
}

/** Phases in which the app is working on its own and the user only has to wait. */
export function isColabPhaseBusy(phase: ColabSessionPhase): boolean {
  return phase !== 'idle' && phase !== 'keeping-warm' && phase !== 'error'
}

export function getGuidanceSeverityLabel(severity: ColabGuidance['severity']): string {
  switch (severity) {
    case 'info': return 'Note'
    case 'warning': return 'Heads up'
    case 'error': return 'Action needed'
  }
}

export function getColabTierLabel(tier: ColabTier): string {
  switch (tier) {
    case 'free': return 'Free'
    case 'pro': return 'Colab Pro'
    case 'pro_plus': return 'Colab Pro+'
    case 'unknown': return 'Plan unknown'
  }
}

/** Milliseconds from now until an ISO time; null when the time is missing or unreadable. */
export function getRemainingMs(targetIso: string | null, nowMs: number): number | null {
  if (!targetIso) {
    return null
  }
  const target = Date.parse(targetIso)
  return Number.isFinite(target) ? Math.max(0, target - nowMs) : null
}

/** "14:05" below an hour, "1 h 05 min" above it. */
export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours} h ${String(minutes).padStart(2, '0')} min`
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/** "Next try in 14:05", or "Trying again now" once the time has come. */
export function formatNextRetry(nextRetryAt: string | null, nowMs: number): string | null {
  const remaining = getRemainingMs(nextRetryAt, nowMs)
  if (remaining === null) {
    return null
  }
  return remaining === 0 ? 'Trying again now' : `Next try in ${formatCountdown(remaining)}`
}

export function formatWarmRemaining(warmUntil: string | null, nowMs: number): string | null {
  const remaining = getRemainingMs(warmUntil, nowMs)
  if (remaining === null) {
    return null
  }
  return remaining === 0 ? 'Releasing soon' : `Kept ready for ${formatCountdown(remaining)}`
}

export function formatElapsedSince(startedAt: string | null | undefined, nowMs: number): string | null {
  if (!startedAt) {
    return null
  }
  const started = Date.parse(startedAt)
  if (!Number.isFinite(started) || started > nowMs) {
    return null
  }
  const totalMinutes = Math.floor((nowMs - started) / 60_000)
  if (totalMinutes < 1) {
    return 'under a minute'
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return hours > 0 ? `${hours} h ${String(minutes).padStart(2, '0')} min` : `${minutes} min`
}

function formatUnitsPerHour(units: number): string {
  return units.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** One line for the GPU list: the name, plus the hourly rate when it is known. */
function formatGpuOptionLabel(option: ColabGpuOption): string {
  return option.computeUnitsPerHour === null
    ? option.label
    : `${option.label} - ${formatUnitsPerHour(option.computeUnitsPerHour)} units/hour`
}

export interface ColabGpuChoice {
  value: string
  label: string
  disabled: boolean
}

/**
 * The GPUs this account can request, plus a saved choice that Google no longer offers.
 * Being listed is not a promise that Google has that GPU free right now.
 */
export function buildGpuChoices(options: ColabGpuOption[], preferredGpu: string): ColabGpuChoice[] {
  const disabled = options.some(option => option.id === 'auto' && !option.eligible)
  const choices: ColabGpuChoice[] = [{ value: 'auto', label: disabled ? 'Automatic (unavailable)' : 'Automatic (recommended)', disabled }]
  for (const option of options) {
    if (option.id === 'auto' || !option.eligible) continue
    choices.push({ value: option.id, label: formatGpuOptionLabel(option), disabled: false })
  }
  if (!choices.some((choice) => choice.value === preferredGpu)) {
    const name = options.find((option) => option.id === preferredGpu)?.label ?? preferredGpu
    // Before the list loads there is nothing to compare the saved choice with.
    choices.push({ value: preferredGpu, label: options.length > 0 ? `${name} (not offered to this account)` : name, disabled: true })
  }
  return choices
}

/** True when the saved GPU choice is unavailable to this sign-in. */
export function isPreferredGpuUnavailable(options: ColabGpuOption[], preferredGpu: string): boolean {
  if (options.length === 0) return false
  const match = options.find((option) => option.id === preferredGpu)
  return match ? !match.eligible : preferredGpu !== 'auto'
}

export function getAccountLine(authState: ColabAuthState): string {
  switch (authState.status) {
    case 'signed-in':
      return authState.account.email ?? 'Signed in to Google'
    case 'signing-in':
      return 'Waiting for Google sign-in in your browser'
    case 'error':
      return authState.message
    case 'signed-out':
      return 'Not signed in'
  }
}

export interface ColabAvailability {
  /** A job may be set to train on Colab. */
  usable: boolean
  /** Why not, in words for the user; null when usable. */
  reason: string | null
  /** What would fix it, so the screen can offer the right action. */
  fix: 'none' | 'sign-in' | 'enable' | 'update-app'
}

interface ColabAvailabilityInput {
  available: boolean
  authState: ColabAuthState
  settings: ColabSettings
}

/** Whether Google Colab can be chosen for a job, and the reason shown when it cannot. */
export function getColabAvailability({ available, authState, settings }: ColabAvailabilityInput): ColabAvailability {
  if (!available) {
    return { usable: false, reason: 'Google Colab training is not available in this build of NAM-BOT.', fix: 'update-app' }
  }
  if (authState.status === 'error' && authState.needsReauth) {
    return { usable: false, reason: 'Your Google sign-in expired. Sign in again to train on Colab.', fix: 'sign-in' }
  }
  if (authState.status !== 'signed-in') {
    return { usable: false, reason: 'Colab is not connected.', fix: 'sign-in' }
  }
  if (!settings.enabled) {
    return { usable: false, reason: 'Google Colab training is turned off in Settings.', fix: 'enable' }
  }
  return { usable: true, reason: null, fix: 'none' }
}

export function needsReauth(authState: ColabAuthState): boolean {
  return authState.status === 'error' && authState.needsReauth
}

interface ColabSummaryInput extends ColabAvailabilityInput {
  status: ColabSessionStatus
}

/** The Google Colab tile shown beside the local readiness tiles on Dashboard and Diagnostics. */
export function getColabDiagnosticSummary({ available, authState, settings, status }: ColabSummaryInput): DiagnosticSummary {
  const title = 'Google Colab'
  if (!available) {
    return { title, status: 'skip', label: 'Unavailable', detail: 'This build of NAM-BOT cannot connect to Google Colab.', checkedAt: null }
  }
  if (authState.status === 'error') {
    return {
      title,
      status: 'fail',
      label: authState.needsReauth ? 'Sign In Again' : 'Sign-in Failed',
      detail: authState.needsReauth ? 'Your Google sign-in expired. Sign in again in Settings.' : authState.message,
      checkedAt: null
    }
  }
  if (authState.status === 'signing-in') {
    return { title, status: 'skip', label: 'Signing In', detail: 'Finish the Google sign-in in your browser.', checkedAt: null }
  }
  if (authState.status === 'signed-out') {
    if (status.cleanupPending) return { title, status: 'warn', label: 'Check GPU release', detail: 'Sign back in to the previous account.', checkedAt: null }
    return {
      title,
      status: 'skip',
      label: 'Not connected',
      detail: '',
      checkedAt: null
    }
  }
  const tier = getColabTierLabel(authState.account.tier)
  const sessions = colabSessions(status)
  const gpus = assignedGpus(status)
  const detail = gpus.length ? `${tier} · ${gpus.join(' + ')}` : tier
  if (!settings.enabled) {
    return { title, status: 'skip', label: 'Training off', detail, checkedAt: null }
  }
  if (sessions.some(entry => entry.phase === 'error' || entry.guidance?.severity === 'error')) {
    return { title, status: 'warn', label: 'Needs attention', detail, checkedAt: null }
  }
  const phases = [...new Set(sessions.filter(entry => entry.phase !== 'idle').map(entry => getColabPhaseLabel(entry.phase)))]
  return { title, status: 'pass', label: phases.join(' / ') || 'Connected', detail, checkedAt: null }
}

/** A plain statement of what the signed-in plan gives, from what NAM-BOT measured on Colab. */
export function getTierStatement(tier: ColabTier | null): string {
  if (!tier || tier === 'unknown') return 'Plan unverified. Colab may use paid compute units.'
  if (tier === 'pro' || tier === 'pro_plus') {
    return 'Your plan can use faster GPUs, when Google has them, and spends compute units while a GPU is assigned. NAM-BOT cannot read your unit balance.'
  }
  return 'Google decides which GPUs are available and may refuse or stop a free run. Automatic tries L4 first when eligible, then T4. NAM-BOT retries when possible.'
}

/** What a paid account spends an hour on the chosen GPU; null for free accounts. */
export function getUnitRateHint(options: ColabGpuOption[], preferredGpu: string, tier: ColabTier | null, currentGpu?: string): string | null {
  if (tier !== 'pro' && tier !== 'pro_plus') {
    return null
  }
  const eligible = options.filter(option => option.eligible && option.id !== 'auto')
  const ids = colabGpuOrder(eligible.map(option => option.id), preferredGpu)
  const rate = (option: ColabGpuOption): string => option.computeUnitsPerHour === null || !Number.isFinite(option.computeUnitsPerHour) || option.computeUnitsPerHour < 0
    ? `${option.label}: rate unknown`
    : `${option.label}: ~${formatUnitsPerHour(option.computeUnitsPerHour)} compute units/hour`
  const current = options.find(option => option.label === currentGpu)
  const next = ids.flatMap(id => eligible.filter(option => option.id === id)).map(rate)
  const prediction = next.join(' · If unavailable, ')
  if (currentGpu) {
    const active = `In use: ${current ? rate(current) : `${currentGpu}: rate unknown`}`
    return prediction && current?.id !== ids[0] ? `${active}. New session: ${prediction}` : active
  }
  return prediction || (options.length ? 'No eligible GPU for this selection.' : null)
}

export function pendingLimitNotice(settings: ColabSettings, auth: ColabAuthState): string | null {
  if (settings.maxSimultaneousJobs !== 2 || effectiveColabLimit(settings, auth) === 2) return null
  if (auth.status !== 'signed-in' || !settings.parallelSignedInAt || settings.parallelSignedInAt !== auth.account.signedInAt) {
    return 'Saved: 2 for a previous sign-in. This sign-in is limited to 1 until you opt in again.'
  }
  if (!settings.enabled) return 'Saved: 2. Colab training is off.'
  return 'Saved: 2. Limited to 1 until Google confirms Pro or Pro+ and your email. Then 2 applies automatically and can double compute unit usage.'
}

/** Current spend counts assigned GPUs even while a reduced limit drains. */
export function queueUsageNotice(settings: ColabSettings, auth: ColabAuthState, status: ColabSessionStatus, options: ColabGpuOption[]): string {
  if (auth.status !== 'signed-in' || auth.account.tier === 'free') return ''
  const gpus = assignedGpus(status)
  const limit = effectiveColabLimit(settings, auth)
  const current = gpus.length ? `${combinedRate(options, gpus)}.` : ''
  if (auth.account.tier === 'unknown') {
    return ['Plan unverified. Paid compute units may apply.', pendingLimitNotice(settings, auth), current].filter(Boolean).join(' ')
  }
  if (gpus.length >= limit) return current
  const forecast = getUnitRateHint(options, settings.preferredGpu, auth.account.tier) ?? 'Hourly rate unknown'
  const label = gpus.length ? 'Possible additional GPU' : limit === 2 ? 'Up to 2 GPUs, each' : 'New GPU'
  return [current, `${label}: ${forecast}`].filter(Boolean).join(' ')
}
