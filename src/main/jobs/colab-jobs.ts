// How the job queue reads and records Colab training. No Electron imports.
import { existsSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import type { ColabGuidance, ColabSessionPhase, ColabSessionStatus } from '../types/colab'
import {
  normalizeJobTrainingTarget,
  type JobColabGuidance,
  type JobColabState,
  type JobRuntimeState,
  type JobTrainingTarget
} from '../types/jobs'
import type { RunDirectorySelection } from './runDirectoryResolver'

/** A queued Colab job that the Colab service is trying to get a GPU for. */
export const COLAB_WAITING_CATEGORY = 'colab_waiting_for_gpu'
/** A Colab job that was in flight when NAM-BOT closed; the next attempt reconnects or starts over. */
export const COLAB_RESUME_CATEGORY = 'colab_resume_pending'
export const COLAB_FAILED_CATEGORY = 'colab_failed'
export const COLAB_UNAVAILABLE_CATEGORY = 'colab_unavailable'
export const COLAB_GPU_UNAVAILABLE_CATEGORY = 'colab_gpu_unavailable'
export const COLAB_RELEASED_CATEGORY = 'colab_runtime_released'

/** Phases in which Colab has not handed NAM-BOT a runtime yet. */
const WAITING_PHASES: ColabSessionPhase[] = ['requesting-runtime', 'waiting-for-capacity']
/** Phases in which a runtime is assigned and the job is being worked on. */
const ASSIGNED_PHASES: ColabSessionPhase[] = ['starting-runtime', 'preparing', 'training', 'reconnecting', 'downloading']
const TIMESTAMP_DIRECTORY_PATTERN = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/

export function isColabWaitingPhase(phase: ColabSessionPhase): boolean {
  return WAITING_PHASES.includes(phase)
}

export function isColabAssignedPhase(phase: string): boolean {
  return ASSIGNED_PHASES.some(assigned => assigned === phase)
}

/** Where this run trains: the run's own record wins (it says 'local' after a fallback), then the job's choice. */
export function getRuntimeTrainingTarget(runtime: JobRuntimeState): JobTrainingTarget {
  return runtime.trainingTarget ?? normalizeJobTrainingTarget(runtime.frozenJob.trainingTarget)
}

export function createColabState(previous?: JobColabState): JobColabState {
  return {
    waitingForGpu: false,
    phase: null,
    message: null,
    nextRetryAt: null,
    attempt: 0,
    guidance: null,
    gpu: previous?.gpu ?? null,
    reconnectCount: 0,
    restartCount: 0,
    ...(previous?.fallback ? { fallback: previous.fallback } : {})
  }
}

export function toJobColabGuidance(guidance: ColabGuidance | null): JobColabGuidance | null {
  return guidance ? { code: guidance.code, severity: guidance.severity, title: guidance.title, body: guidance.body } : null
}

/** Copies what the Colab session says about this job onto the job. Returns true when something changed. */
export function applyColabStatus(state: JobColabState, status: ColabSessionStatus, waitingInQueue: boolean): boolean {
  const next: JobColabState = {
    ...state,
    waitingForGpu: waitingInQueue && isColabWaitingPhase(status.phase),
    phase: status.phase,
    message: status.message || null,
    nextRetryAt: isColabWaitingPhase(status.phase) ? status.nextRetryAt : null,
    attempt: status.attempt,
    guidance: toJobColabGuidance(status.guidance),
    gpu: status.runtime?.gpu ?? state.gpu,
    reconnectCount: Math.max(state.reconnectCount, status.reconnectCount)
  }
  if (JSON.stringify(next) === JSON.stringify(state)) return false
  Object.assign(state, next)
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function normalizeGuidance(value: unknown): JobColabGuidance | null {
  if (!isRecord(value) || typeof value.code !== 'string' || typeof value.title !== 'string' || typeof value.body !== 'string') return null
  const severity = value.severity === 'warning' || value.severity === 'error' ? value.severity : 'info'
  return { code: value.code, severity, title: value.title, body: value.body }
}

/** Reads a saved Colab job state. Records saved before Colab training existed have none. */
export function normalizeColabState(value: unknown): JobColabState | undefined {
  if (!isRecord(value)) return undefined
  const fallback = isRecord(value.fallback) && typeof value.fallback.at === 'string' && typeof value.fallback.reason === 'string'
    ? { at: value.fallback.at, reason: value.fallback.reason }
    : null
  return {
    waitingForGpu: value.waitingForGpu === true,
    phase: typeof value.phase === 'string' ? value.phase : null,
    message: typeof value.message === 'string' ? value.message : null,
    nextRetryAt: typeof value.nextRetryAt === 'string' ? value.nextRetryAt : null,
    attempt: asCount(value.attempt),
    guidance: normalizeGuidance(value.guidance),
    gpu: typeof value.gpu === 'string' ? value.gpu : null,
    reconnectCount: asCount(value.reconnectCount),
    restartCount: asCount(value.restartCount),
    ...(value.resumePending === true ? { resumePending: true } : {}),
    ...(fallback ? { fallback } : {})
  }
}

/** Folder name for one Colab run inside the job's output folder, for example 2026-12-10-21-03-11-colab. */
export function buildColabRunFolderName(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}-colab`
}

function getCreatedAtMs(path: string): number {
  const stats = statSync(path)
  return stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs
}

/**
 * Finds the trainer's run folder inside a Colab run's own folder. The trainer names its
 * folder by the Colab runtime's clock (UTC), so the name cannot be compared with local time
 * as a local run's folder is. Only this run writes here, so the folder that appeared last
 * is the one of the trainer process that ran last (a job restarted on a new runtime may
 * leave an earlier one behind).
 */
export function selectMirroredRunDirectory(colabRunRoot: string): RunDirectorySelection {
  if (!colabRunRoot || !existsSync(colabRunRoot)) {
    return { detectedRunDirectory: null, kind: 'none', reason: 'output_root_missing' }
  }
  let newest: { path: string; createdAtMs: number } | null = null
  let hasRootArtifacts = false
  for (const entry of readdirSync(colabRunRoot, { withFileTypes: true })) {
    const fullPath = join(colabRunRoot, entry.name)
    try {
      if (entry.isDirectory() && TIMESTAMP_DIRECTORY_PATTERN.test(entry.name)) {
        const createdAtMs = getCreatedAtMs(fullPath)
        if (!newest || createdAtMs > newest.createdAtMs
          || (createdAtMs === newest.createdAtMs && fullPath > newest.path)) newest = { path: fullPath, createdAtMs }
        continue
      }
      const name = entry.name.toLowerCase()
      if (entry.isFile() && (name.endsWith('.ckpt') || name.endsWith('.nam') || name.endsWith('comparison.png'))) {
        hasRootArtifacts = true
      }
    } catch {
      // A folder that disappears mid-scan is not this run's folder.
    }
  }
  if (newest) {
    return { detectedRunDirectory: newest.path, kind: 'timestamp', reason: 'newest_mirrored_run_directory' }
  }
  if (hasRootArtifacts) {
    return { detectedRunDirectory: colabRunRoot, kind: 'root', reason: 'root_artifacts_detected' }
  }
  return { detectedRunDirectory: null, kind: 'none', reason: 'no_matching_run_directory' }
}
