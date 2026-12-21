// What the session engine remembers across app restarts (no secrets): the runtime it holds,
// the job in flight, every runtime it created (so only its own are ever deleted) and when
// Colab last refused, so a restart does not ask again too early.
import type { ColabRuntimeSpecKey } from './colab-api'
import { parseSpecKey } from './colab-api'
import type { RefusalKind } from './session-policy'

export interface PersistedRuntime {
  name: string
  gpu: string
  spec: ColabRuntimeSpecKey
  startedAt: string
  kernelId: string | null
  /** pip requirement already installed on this runtime, or null. */
  installedSpec: string | null
}

export interface PersistedJob {
  jobId: string
  /** Bytes of train.log already delivered. */
  logOffset: number
  /** Bytes of esr-history.jsonl already mirrored. */
  esrOffset: number
  startedAt: string
  restartCount: number
}

export interface PersistedRefusal {
  at: number
  kind: RefusalKind
  retryAt: number
  attempt: number
}

/** A create can finish after the caller stopped polling, even after app exit. */
export interface PendingCreate {
  name: string
  jobId?: string
  firstMissingAt?: number
  attempt?: number
  account: string | null
  operation: string | null
  observed: boolean
}

export interface PersistedState {
  version: 1
  runtime: PersistedRuntime | null
  job: PersistedJob | null
  /** Names of runtimes this installation asked Colab to create and has not seen deleted. */
  knownRuntimes: string[]
  pendingCreate: PendingCreate | null
  /** Reconciled missing requests still checked for exceptionally late allocations. */
  lateCreates: { name: string; account: string | null; until: number }[]
  /** Epoch ms of recent creations, for pacing. */
  createTimes: number[]
  refusal: PersistedRefusal | null
  /** ISO time Google reported the account as blocked from Colab runtimes; cleared by a new sign-in. */
  blockedAt: string | null
  /**
   * One-way fingerprint of the Google account the refusal and creation times belong to (not the
   * address itself), so they survive signing out and in again with the same account.
   */
  cooldownAccount: string | null
}

export function emptyState(): PersistedState {
  return { version: 1, runtime: null, job: null, knownRuntimes: [], pendingCreate: null, lateCreates: [], createTimes: [], refusal: null, blockedAt: null, cooldownAccount: null }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

const REFUSAL_KINDS: readonly RefusalKind[] = ['quota', 'capacity', 'rate-limit', 'runtimes-in-use']

export function parseState(serialized: string | null): PersistedState {
  const state = emptyState()
  if (!serialized) {
    return state
  }
  let value: unknown
  try {
    value = JSON.parse(serialized)
  } catch {
    return state
  }
  if (!isRecord(value) || value.version !== 1) {
    return state
  }
  if (isRecord(value.runtime) && typeof value.runtime.name === 'string') {
    const spec = parseSpecKey(value.runtime.spec)
    if (spec) {
      state.runtime = {
        name: value.runtime.name,
        gpu: typeof value.runtime.gpu === 'string' ? value.runtime.gpu : spec.accelerator,
        spec,
        startedAt: typeof value.runtime.startedAt === 'string' ? value.runtime.startedAt : new Date(0).toISOString(),
        kernelId: typeof value.runtime.kernelId === 'string' ? value.runtime.kernelId : null,
        installedSpec: typeof value.runtime.installedSpec === 'string' ? value.runtime.installedSpec : null
      }
    }
  }
  if (isRecord(value.job) && typeof value.job.jobId === 'string') {
    state.job = {
      jobId: value.job.jobId,
      logOffset: Math.max(0, asNumber(value.job.logOffset)),
      esrOffset: Math.max(0, asNumber(value.job.esrOffset)),
      startedAt: typeof value.job.startedAt === 'string' ? value.job.startedAt : new Date(0).toISOString(),
      restartCount: Math.max(0, asNumber(value.job.restartCount))
    }
  }
  if (Array.isArray(value.knownRuntimes)) {
    state.knownRuntimes = value.knownRuntimes.filter((name): name is string => typeof name === 'string')
  }
  const pending = value.pendingCreate
  if (isRecord(pending) && typeof pending.name === 'string' && /^runtimes\/nam-bot-[a-f0-9]{20}$/.test(pending.name)
    && state.knownRuntimes.includes(pending.name) && state.runtime?.name !== pending.name) {
    state.pendingCreate = {
      name: pending.name,
      ...(typeof pending.jobId === 'string' ? { jobId: pending.jobId } : {}),
      ...(typeof pending.firstMissingAt === 'number' ? { firstMissingAt: pending.firstMissingAt } : {}),
      ...(typeof pending.attempt === 'number' ? { attempt: Math.max(1, pending.attempt) } : {}),
      account: typeof pending.account === 'string' ? pending.account : null,
      operation: typeof pending.operation === 'string' && /^operations\/[\w.-]+$/.test(pending.operation) ? pending.operation : null,
      observed: pending.observed === true
    }
  }
  if (Array.isArray(value.lateCreates)) {
    for (const entry of value.lateCreates) {
      if (isRecord(entry) && typeof entry.name === 'string' && /^runtimes\/nam-bot-[a-f0-9]{20}$/.test(entry.name)
        && state.knownRuntimes.includes(entry.name) && entry.name !== state.pendingCreate?.name && entry.name !== state.runtime?.name
        && typeof entry.until === 'number' && (entry.account === null || typeof entry.account === 'string')) {
        state.lateCreates.push({ name: entry.name, account: entry.account, until: entry.until })
      }
    }
  }
  if (Array.isArray(value.createTimes)) {
    state.createTimes = value.createTimes.filter((time): time is number => typeof time === 'number' && Number.isFinite(time))
  }
  if (isRecord(value.refusal)) {
    const kind = REFUSAL_KINDS.find((entry) => isRecord(value.refusal) && entry === value.refusal.kind)
    if (kind) {
      state.refusal = { at: asNumber(value.refusal.at), kind, retryAt: asNumber(value.refusal.retryAt), attempt: Math.max(1, asNumber(value.refusal.attempt, 1)) }
    }
  }
  state.blockedAt = typeof value.blockedAt === 'string' ? value.blockedAt : null
  state.cooldownAccount = typeof value.cooldownAccount === 'string' ? value.cooldownAccount : null
  return state
}

/** Where a job's files live on the runtime. Contents-API paths (no leading slash). */
export interface RemoteJobPaths {
  root: string
  workspace: string
  outputs: string
  log: string
  exitCode: string
  esr: string
  controls: string
  evidence: string
}

export const REMOTE_ROOT = 'content/nam-bot'

export function remoteJobPaths(jobId: string): RemoteJobPaths {
  const workspace = `${REMOTE_ROOT}/jobs/${jobId.replace(/[^A-Za-z0-9._-]/g, '_')}`
  return {
    root: REMOTE_ROOT,
    workspace,
    outputs: `${workspace}/outputs`,
    log: `${workspace}/train.log`,
    exitCode: `${workspace}/exit-code.txt`,
    esr: `${workspace}/esr-history.jsonl`,
    controls: `${workspace}/training-controls`,
    evidence: `${workspace}/final-report-evidence.json`
  }
}

/** "checkpoint_epoch_epoch=0012.ckpt" -> 13 completed epochs; null for other files. */
export function completedEpochsOfCheckpoint(fileName: string): number | null {
  const match = /^checkpoint_epoch_(?:epoch=)?(\d+)\.ckpt$/.exec(fileName)
  return match ? Number.parseInt(match[1], 10) + 1 : null
}

/** Keeps only complete ESR records up to maxEpoch, as the trainer had them at that checkpoint. */
export function truncateEsrHistory(text: string, maxEpoch: number): string {
  const kept: string[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) {
      continue
    }
    try {
      const record: unknown = JSON.parse(line)
      if (isRecord(record) && typeof record.epoch === 'number' && record.epoch <= maxEpoch) {
        kept.push(line)
      }
    } catch {
      // A half-written last line is dropped.
    }
  }
  return kept.length > 0 ? `${kept.join('\n')}\n` : ''
}
