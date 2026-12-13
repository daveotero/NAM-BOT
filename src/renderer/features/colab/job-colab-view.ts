import { normalizeJobTrainingTarget, type JobRuntimeState } from '../../../shared/training'
import type { ColabSessionPhase, ColabSessionStatus } from '../../state/colab-api'
import { getColabQueueState } from '../jobs/job-helpers'
import { getColabPhaseSentence } from './colab-presentation'

const PHASES: readonly ColabSessionPhase[] = [
  'idle', 'requesting-runtime', 'waiting-for-capacity', 'starting-runtime', 'preparing',
  'training', 'reconnecting', 'downloading', 'keeping-warm', 'releasing', 'error'
]

export interface JobColabView {
  /** Null for a job that is only marked for Colab, or has finished. */
  live: {
    phase: ColabSessionPhase
    message: string
    guidance: { severity: 'info' | 'warning' | 'error'; title: string; body: string } | null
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
  const base = { gpu: recorded?.gpu ?? null, fallback }
  if (isFinished(runtime) || fallback) {
    return { ...base, live: null }
  }

  const queueState = getColabQueueState(runtime)
  const fromSession = session.jobId === runtime.jobId && session.phase !== 'idle'
  const source = fromSession ? session : recorded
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
    gpu: (fromSession ? session.runtime?.gpu : null) || base.gpu,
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
