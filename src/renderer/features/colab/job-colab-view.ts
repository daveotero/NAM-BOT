import { normalizeJobTrainingTarget, type JobColabGuidance, type JobRuntimeState } from '../../../shared/training'
import type { ColabSessionPhase, ColabSessionStatus } from '../../state/colab-api'
import { getColabQueueState, getRuntimeLane } from '../jobs/job-helpers'
import { getColabPhaseSentence } from './colab-presentation'
import { colabSessions } from './colab-sessions'

const PHASES: readonly ColabSessionPhase[] = [
  'idle', 'requesting-runtime', 'waiting-for-capacity', 'starting-runtime', 'preparing',
  'training', 'reconnecting', 'downloading', 'keeping-warm', 'releasing', 'error'
]

export interface JobColabView {
  /** Null for a job that is only marked for Colab, or has finished. */
  live: {
    phase: ColabSessionPhase
    message: string
    guidance: JobColabGuidance | null
    nextRetryAt: string | null
    attempt: number
    reconnectCount: number
  } | null
  gpu: string | null
  /** The job was meant for Colab but runs, or ran, on this computer. */
  fallback: { headline: string; reason: string } | null
}

function isFinished(runtime: JobRuntimeState): boolean {
  return runtime.status === 'succeeded' || runtime.status === 'failed' || runtime.status === 'canceled'
}

/** True when this run trains on Colab, or was meant to and fell back to this computer. */
export function isColabRuntime(runtime: JobRuntimeState): boolean {
  return (runtime.trainingTarget ?? normalizeJobTrainingTarget(runtime.frozenJob.trainingTarget)) === 'colab'
    || runtime.colab?.fallback !== undefined
}

function getFallbackHeadline(runtime: JobRuntimeState): string {
  if (runtime.status === 'queued' || runtime.status === 'validating') return 'Will train on this computer instead'
  if (runtime.status === 'succeeded') return 'Trained on this computer instead'
  return isFinished(runtime) ? 'Moved to this computer' : 'Training on this computer instead'
}

/** Keep the actual lane independent of both the default and the job's original request. */
export function runtimeLocation(runtime: JobRuntimeState, session: ColabSessionStatus, compact = false): string {
  if (getRuntimeLane(runtime) === 'both') return 'Both'
  if (getRuntimeLane(runtime) === 'colab' && !runtime.colab?.fallback) {
    const gpu = getJobColabView(runtime, session)?.gpu || runtime.deviceSummary?.deviceName
    return [compact ? 'Colab' : 'Google Colab', gpu].filter(Boolean).join(' ')
  }
  const device = runtime.deviceSummary
  const hardware = device?.acceleratorUsed === 'gpu' ? device.deviceName || 'GPU' : device?.acceleratorUsed?.toUpperCase()
  const label = compact ? 'Local' : 'This computer'
  return [label, hardware, runtime.colab?.fallback ? '(fallback)' : null].filter(Boolean).join(' · ')
}

/**
 * What to show about Colab for one job: the live session when it is working on this job,
 * otherwise what the queue recorded on the job itself.
 */
export function getJobColabView(runtime: JobRuntimeState, session: ColabSessionStatus): JobColabView | null {
  if (!isColabRuntime(runtime)) {
    return null
  }
  const recorded = runtime.colab
  const fallback = recorded?.fallback
    ? { headline: getFallbackHeadline(runtime), reason: recorded.fallback.reason }
    : null
  const base = { gpu: fallback ? null : recorded?.gpu ?? null, fallback }
  if (isFinished(runtime) || fallback) {
    return { ...base, live: null }
  }

  const queueState = getColabQueueState(runtime)
  const fromSession = colabSessions(session).find(entry => entry.jobId === runtime.jobId && entry.phase !== 'idle')
  const source = fromSession ?? recorded
  let phase = PHASES.find((candidate) => candidate === source?.phase)
  // A queued job is waiting or reconnecting, whatever was last recorded while it ran, and never in error.
  if (queueState && (!fromSession || phase === 'error')) {
    phase = queueState === 'resuming' ? 'reconnecting' : 'waiting-for-capacity'
  } else if (!fromSession && runtime.status === 'queued') {
    phase = undefined
  }
  if (!phase || phase === 'idle') {
    return { ...base, live: null }
  }

  const resumeMessage = queueState === 'resuming' && !fromSession
    ? 'Interrupted when NAM-BOT closed. It reconnects to the Google GPU, or starts over.'
    : null
  return {
    gpu: fromSession?.runtime?.gpu || base.gpu,
    fallback,
    live: {
      phase,
      message: resumeMessage ?? (source?.message?.trim() || getColabPhaseSentence(phase)),
      guidance: source?.guidance ?? null,
      nextRetryAt: source?.nextRetryAt ?? null,
      attempt: resumeMessage ? 0 : source?.attempt ?? 0,
      reconnectCount: source?.reconnectCount ?? 0
    }
  }
}
