// The Colab session engine: gets a GPU runtime (waiting in line when Colab refuses), keeps
// one runtime for consecutive jobs, runs a job's training in a busy kernel cell, follows it
// over HTTP while a held websocket keeps the runtime attached, survives drops, sleep and app
// restarts, restarts the job when Colab takes the runtime back, and releases the runtime
// when it is no longer needed. It deletes only runtimes it created itself and never runs
// anything on a runtime except the real setup and training cells.
import { createHash } from 'crypto'
import { appendFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { StringDecoder } from 'string_decoder'
import { normalizeStoppingPolicyForTraining } from '../../shared/convergence'
import { buildTrainingMetricsScript, TRAINING_METRICS_FILENAME } from '../backend/training-metrics-script'
import { resolveJobConfigs } from '../config/configBuilder'
import {
  COLAB_RESUME_DIR as RESUME_DIR,
  ColabAuthState,
  ColabDownloadedFile,
  ColabGpuOption,
  ColabGuidance,
  ColabJobHandlers,
  ColabJobOutcome,
  ColabJobRequest,
  ColabJobRestart,
  ColabJobRestartReason,
  ColabJobResult,
  ColabLogger,
  ColabRuntimeInfo,
  ColabSessionPhase,
  ColabSessionStatus,
  ColabSettings,
  ColabStateStore,
  ColabTier,
  ColabTrainingService,
  normalizeColabSettings
} from '../types/colab'
import type { JobSpec } from '../types/jobs'
import { accountFingerprint } from './account-identity'
import { ColabAuthError, ColabAuthManager } from './auth-manager'
import { ColabApiError, ColabRuntime, ColabRuntimeSpec, ColabRuntimeSpecKey, createRuntimeId, extractErrorReason } from './colab-api'
import { CanceledError, Clock, ColabApi, HoldEventKind, isCanceled, RuntimeTransport, sleep, TransportFactory } from './engine-types'
import { buildGpuOptions, gpuLabel, maxSessionMs, parseTier, resolveGpuCandidates } from './gpu-options'
import {
  accountBlockedGuidance,
  capacityUnavailableGuidance,
  classifyColabError,
  describeError,
  gaveUpWaitingGuidance,
  networkOfflineGuidance,
  notSignedInGuidance,
  quotaExhaustedGuidance,
  reauthRequiredGuidance,
  reconnectingGuidance,
  runtimeLostForGoodGuidance,
  runtimeReclaimedGuidance,
  runtimesInUseGuidance,
  sessionLimitGuidance,
  trainingGuidance
} from './guidance'
import type { ExecuteResult } from './jupyter-transport'
import { installCell, latencyCell, parseLatencyOutput, removeJobCell, resetJobCell, trainingCell } from './remote-cells'
import { DEFAULT_NAM_PACKAGE_SPEC, TrainingCellArgs } from './remote-scripts'
import {
  DEFAULT_ENGINE_TIMINGS,
  effectiveKeepWarmMinutes,
  EngineTimings,
  nextCreateAllowedAt,
  RefusalKind,
  refusalRetryDelayMs
} from './session-policy'
import {
  completedEpochsOfCheckpoint,
  emptyState,
  parseState,
  PendingCreate,
  PersistedRefusal,
  PersistedState,
  REMOTE_ROOT,
  RemoteJobPaths,
  remoteJobPaths,
  selectAccountPolicy,
  truncateEsrHistory
} from './session-state'

export interface EngineDeps {
  auth: ColabAuthManager
  api: ColabApi
  createTransport: TransportFactory
  stateStore: ColabStateStore
  clock: Clock
  logger: ColabLogger
  settings: ColabSettings
  timings?: Partial<EngineTimings>
  pool?: {
    state: PersistedState
    policy: PersistedState
    save(): void
    acquire(signal: AbortSignal): Promise<() => void>
    allocationBlocked(): boolean
    switchingAccount(): boolean
    hasOtherRuntime(): boolean
    deferAllocation(): boolean
    spare(): boolean
  }
}

class DeferredAllocation extends Error {}
class AdmissionChanged extends Error {}

interface Session {
  name: string
  gpu: string
  spec: ColabRuntimeSpecKey
  startedAt: number
  transport: RuntimeTransport
  kernelId: string | null
  installedSpec: string | null
  holdAbort: AbortController | null
  holdConnects: number
  /** Aborted once Colab says the runtime no longer exists; calls waiting on it give up at once. */
  gone: AbortController
  checkingGone: boolean
}

interface ResumePoint {
  /** Checkpoint path relative to the job's remote workspace. */
  relativePath: string
  epochs: number
}

interface JobRun {
  request: ColabJobRequest
  handlers: ColabJobHandlers
  abort: AbortController
  signal: AbortSignal
  paths: RemoteJobPaths
  startedAt: number
  done: Promise<void>
  settle: () => void
  cancelRequested: boolean
  /** The app is closing and leaves the training running on Colab. */
  detach: boolean
  /** The runtime is about to be deleted, so stopping the trainer politely is pointless. */
  skipCleanup: boolean
  logOffset: number
  esrOffset: number
  esrTail: string
  epochsCompleted: number
  lastEsr: number | null
  reconnectCount: number
  restartCount: number
  queueWaitMs: number
  gpu: string | null
  downloads: ColabDownloadedFile[]
  verifiedReattachment: boolean
  cellStarted: boolean
  cellResult: ExecuteResult | null
  cellEndedAt: number | null
  cellsRunning: number
  pendingControls: Map<string, number>
  readyMirrored: boolean
  convergenceText: string
  mirrored: Set<string>
  resume: ResumePoint | null
  usedResume: boolean
  noResume: boolean
  latencySamples: number | null
  warnedLimit: boolean
  restartGuidance: ColabGuidance | null
  lastPersistAt: number
}

interface StatusView {
  phase: ColabSessionPhase
  jobId: string | null
  message: string
  guidance: ColabGuidance | null
  nextRetryAt: string | null
  attempt: number
  warmUntil: string | null
}

class RuntimeLostError extends Error {
  constructor(readonly reason: ColabJobRestartReason) {
    super(`Lost the Colab runtime (${reason})`)
    this.name = 'RuntimeLostError'
  }
}

class GaveUpWaitingError extends Error {
  constructor(readonly kind: RefusalKind, readonly waitedMs: number) {
    super('Colab did not provide a GPU in time')
    this.name = 'GaveUpWaitingError'
  }
}

/** Google blocked the account from Colab runtimes (DENYLISTED). Never retried automatically. */
class AccountBlockedError extends Error {
  constructor() {
    super('Google has blocked this account from Colab runtimes')
    this.name = 'AccountBlockedError'
  }
}

class NoEligibleGpuError extends Error {}
class QueueResumeRequired extends Error {}

class JobFailure extends Error {
  constructor(message: string, readonly guidance: ColabGuidance | null = null) {
    super(message)
    this.name = 'JobFailure'
  }
}

class UploadApprovalRequired extends JobFailure {
  constructor() {
    super('Select Training location again to approve a fresh Colab upload for this sign-in.')
  }
}

type Verdict = 'alive' | 'gone' | 'offline' | 'unreachable' | 'auth'
type CreateAttempt =
  | { kind: 'created'; runtime: ColabRuntime }
  | { kind: 'refused'; problem: 'quota' | 'capacity' | 'rate-limit' | 'too-many' }
  | { kind: 'retry' }

const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024
const CONTROLS_DIR = 'training-controls'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function absolute(path: string): string {
  return `/${path}`
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function atomicWrite(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.colab-tmp`
  writeFileSync(temporary, data)
  renameSync(temporary, path)
}

function listFilesRecursive(root: string, prefix = ''): string[] {
  if (!existsSync(root)) {
    return []
  }
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(join(root, entry.name), relative))
    } else if (entry.isFile()) {
      files.push(relative)
    }
  }
  return files
}

export function parseEsrTail(text: string): { epoch: number; esr: number | null } | null {
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record: unknown = JSON.parse(lines[index])
      if (isRecord(record) && typeof record.epoch === 'number') {
        const first: unknown = Array.isArray(record.models) ? record.models[0] : null
        return { epoch: record.epoch, esr: isRecord(first) && typeof first.esr === 'number' ? first.esr : null }
      }
    } catch {
      // A partially received line; an earlier complete one is used.
    }
  }
  return null
}

/** The runtime is created with a GPU, so "auto" means the GPU (mirrors the local CUDA choice). */
export function withGpuTrainer(learningConfig: Record<string, unknown>): Record<string, unknown> {
  const trainer: Record<string, unknown> = isRecord(learningConfig.trainer) ? { ...learningConfig.trainer } : {}
  if (!('accelerator' in trainer) || trainer.accelerator === 'auto') {
    trainer.accelerator = 'gpu'
  }
  if (!('devices' in trainer)) {
    trainer.devices = 1
  }
  return { ...learningConfig, trainer }
}

export class ColabSessionEngine implements ColabTrainingService {
  private readonly auth: ColabAuthManager
  private readonly api: ColabApi
  private readonly clock: Clock
  private readonly log: ColabLogger
  private readonly timings: EngineTimings
  private settings: ColabSettings
  private readonly persisted: PersistedState
  private readonly policy: PersistedState
  private session: Session | null = null
  private active: JobRun | null = null
  private readonly waiting = new Set<JobRun>()
  private view: StatusView = { phase: 'idle', jobId: null, message: 'No Colab GPU is in use.', guidance: null, nextRetryAt: null, attempt: 0, warmUntil: null }
  private link = { wsDown: false, httpDown: false, offline: false }
  private status: ColabSessionStatus
  private readonly statusListeners = new Set<(status: ColabSessionStatus) => void>()
  private readonly wakers = new Set<() => void>()
  private startup: Promise<void>
  private releasing: Promise<void> | null = null
  private warmTimer: unknown = null
  private healthTimer: unknown = null
  private warmStartedAt = 0
  private warmMode: 'handoff' | 'extended' | 'reattach' | null = null
  private leftoverTimer: unknown = null
  private leftoverFailures = 0
  /** A second look at the saved runtime joins the one in flight instead of attaching twice. */
  private adopting: Promise<Session | null> | null = null
  /** Name of the runtime a creation request is out for; never treated as a leftover. */
  private creating: string | null = null
  private pendingCleanup: Promise<void> | null = null
  private disposed = false

  constructor(private readonly deps: EngineDeps) {
    this.auth = deps.auth
    this.api = deps.api
    this.clock = deps.clock
    this.log = deps.logger
    this.timings = { ...DEFAULT_ENGINE_TIMINGS, ...deps.timings }
    this.settings = normalizeColabSettings(deps.settings)
    this.persisted = deps.pool?.state ?? this.loadState()
    this.policy = deps.pool?.policy ?? this.persisted
    if (this.policy === this.persisted) {
      if (this.persisted.knownRuntimes.length && !this.persisted.ownerAccount && this.policy.cooldownAccount) {
        this.persisted.ownerAccount = this.persisted.pendingCreate?.account ?? this.policy.cooldownAccount
      }
      this.selectPolicy()
    }
    this.status = this.buildStatus()
    if (this.policy === this.persisted) this.auth.setTierDetector(async () => parseTier(await this.callApi(() => this.api.getSubscriptionTier())))
    this.startup = this.initialize().catch((error: unknown) => {
      this.log.warn('Colab startup check failed:', describeError(error))
    })
  }

  // -------------------------------------------------------------------------------------
  // Public service
  // -------------------------------------------------------------------------------------

  getAuthState(): ColabAuthState {
    return this.auth.getState()
  }

  private selectPolicy(): void {
    selectAccountPolicy(this.policy, accountFingerprint(this.auth.getAccountEmail()), this.clock.now(), this.timings.createWindowMs)
  }

  async signIn(requiredEmail?: string): Promise<ColabAuthState> {
    const generation = this.auth.getGeneration()
    const state = await this.auth.signIn(requiredEmail)
    if (state.status === 'signed-in' && generation !== this.auth.getGeneration() && !this.disposed) {
      this.selectPolicy()
      // A new sign-in is the user's own decision to try Colab again after a block.
      this.policy.blockedAt = null
      this.save()
      this.afterSignIn()
    }
    return state
  }

  afterSignIn(): void {
    this.startup = this.startup.then(() => this.initialize()).catch((error: unknown) => {
      this.log.warn('Colab startup check failed:', describeError(error))
    }).then(() => this.clearSettledProblem())
  }

  /**
   * After a new sign-in: a problem shown with no job and no runtime behind it (an expired
   * sign-in, a block the user asked to try again, a release that has now gone through) is over.
   */
  private clearSettledProblem(): void {
    if (this.disposed || this.active || this.session || this.view.phase !== 'error' || this.hasLeftovers()) {
      return
    }
    this.setView({ phase: 'idle', jobId: null, message: 'No Colab GPU is in use.', guidance: null, nextRetryAt: null, attempt: 0, warmUntil: null })
  }

  cancelSignIn(): void {
    this.auth.cancelSignIn()
  }

  assertCanSignOut(): void {
    if (this.persisted.job || this.active?.gpu || this.active?.request.resumePending ||
      (this.active && this.session)) {
      throw new Error('Finish or stop the active Colab job before signing out.')
    }
  }

  async signOut(): Promise<void> {
    this.assertCanSignOut()
    await this.releaseRuntime()
    const account = accountFingerprint(this.auth.getAccountEmail()) ?? this.policy.cooldownAccount
    await this.auth.signOut()
    this.afterSignOut(account)
  }

  afterSignOut(account: string | null): void {
    this.clearLeftoverTimer()
    // An outstanding creation stays on record even if another account signs in first.
    const unreleased = this.persisted.knownRuntimes
    // So does the wait Google imposed: signing out and in again must not ask for a GPU early.
    const now = this.clock.now()
    const refusal = this.policy.refusal && this.policy.refusal.retryAt > now ? this.policy.refusal : null
    const createTimes = this.policy.createTimes.filter((time) => now - time < this.timings.createWindowMs)
    const coolingDown = refusal !== null || createTimes.length > 0 || !!this.policy.blockedAt || !!this.policy.otherAccounts?.length
    Object.assign(this.persisted, { ...emptyState(), knownRuntimes: unreleased, pendingCreate: this.persisted.pendingCreate,
      ownerAccount: this.persisted.ownerAccount ?? account ?? undefined,
      lateCreates: this.persisted.lateCreates,
      ...(this.policy === this.persisted ? { refusal, createTimes, blockedAt: this.policy.blockedAt,
        cooldownAccount: coolingDown ? account : null } : {}) })
    if (this.deps.pool || unreleased.length > 0 || coolingDown) {
      this.save()
    } else {
      try {
        this.deps.stateStore.clear()
      } catch (error) {
        this.log.warn('Could not clear the Colab session state:', describeError(error))
      }
    }
    this.setView({
      phase: unreleased.length > 0 ? 'error' : 'idle',
      jobId: null,
      message: unreleased.length > 0
        ? 'NAM-BOT could not confirm that the Colab GPU was released before signing out. Sign in again and NAM-BOT releases it, or end the session in Colab (Runtime, Manage sessions).'
        : 'No Colab GPU is in use.',
      guidance: null,
      nextRetryAt: null,
      attempt: 0,
      warmUntil: null
    })
  }

  getStatus(): ColabSessionStatus {
    return this.status
  }

  onStatus(listener: (status: ColabSessionStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  onAuthState(listener: (state: ColabAuthState) => void): () => void {
    return this.auth.onState(listener)
  }

  /** The first option is always 'auto', priced for the recommended GPU if known. */
  async listGpuOptions(): Promise<ColabGpuOption[]> {
    if (!this.auth.isSignedIn()) {
      return buildGpuOptions(null, 'unknown')
    }
    try {
      if (this.auth.getTier() === 'unknown') await this.auth.refreshTier()
      const specs = await this.callApi(() => this.api.listRuntimeSpecs())
      return buildGpuOptions(specs, this.auth.getTier())
    } catch (error) {
      this.log.warn('Could not list Colab GPU types:', describeError(error))
      throw new Error('Check your connection and try again.')
    }
  }

  updateSettings(settings: ColabSettings): void {
    this.settings = normalizeColabSettings(settings)
    for (const wake of [...this.wakers]) {
      wake()
    }
    if (this.warmTimer !== null && this.warmMode !== 'reattach' && !this.active && this.session && !this.persisted.job) {
      this.armKeepWarm(this.warmStartedAt)
    }
  }

  /** Resolves when the startup look for leftover runtimes has finished. */
  async whenReady(): Promise<void> {
    await this.startup
  }

  async getResumableJobs(): Promise<string[]> {
    try {
      await this.startup
      if (!this.persisted.job || this.active || this.disposed || !this.auth.isSignedIn() || !this.ownsAccount()) {
        return []
      }
      if (!this.session && this.persisted.runtime) {
        // Offline at startup: look once more now.
        await this.adoptSavedRuntime()
      }
      return this.session?.kernelId && this.persisted.job && !this.active && this.ownsAccount() ? [this.persisted.job.jobId] : []
    } catch (error) {
      this.log.warn('Could not check for a Colab training to reconnect to:', describeError(error))
      return []
    }
  }

  async runJob(request: ColabJobRequest, handlers: ColabJobHandlers): Promise<ColabJobResult> {
    const abort = new AbortController()
    let settle: () => void = () => undefined
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    const job: JobRun = {
      request,
      handlers: this.guardHandlers(handlers),
      abort,
      signal: abort.signal,
      paths: remoteJobPaths(request.jobId),
      startedAt: this.clock.now(),
      done,
      settle,
      cancelRequested: false,
      detach: false,
      skipCleanup: false,
      logOffset: 0,
      esrOffset: 0,
      esrTail: '',
      epochsCompleted: 0,
      lastEsr: null,
      reconnectCount: 0,
      restartCount: 0,
      queueWaitMs: 0,
      gpu: null,
      downloads: [],
      verifiedReattachment: false,
      cellStarted: false,
      cellResult: null,
      cellEndedAt: null,
      cellsRunning: 0,
      pendingControls: new Map<string, number>(),
      readyMirrored: false,
      convergenceText: '',
      mirrored: new Set<string>(),
      resume: null,
      usedResume: false,
      noResume: false,
      latencySamples: null,
      warnedLimit: false,
      restartGuidance: null,
      lastPersistAt: 0
    }
    const cancel = (): void => {
      job.cancelRequested = true
      abort.abort()
    }
    request.cancelSignal?.addEventListener('abort', cancel, { once: true })
    if (request.cancelSignal?.aborted) cancel()
    let result: ColabJobResult | null = null
    try {
      // The queue may move on before a force-stopped predecessor has finished
      // cleanup. Keep the next attempt cancelable even before it owns the lane.
      while (this.active && !job.signal.aborted && !this.disposed) {
        if (!this.active.signal.aborted) throw new Error('A Colab training job is already running')
        this.waiting.add(job)
        let wake = (): void => undefined
        const stopped = new Promise<void>(resolve => { wake = resolve })
        job.signal.addEventListener('abort', wake, { once: true })
        try {
          await Promise.race([this.active.done, stopped])
        } finally {
          job.signal.removeEventListener('abort', wake)
          this.waiting.delete(job)
        }
      }
      if (job.signal.aborted || this.disposed) {
        return this.result(job, 'canceled', null, 'Training on Colab was canceled before it started.', null)
      }
      this.active = job
      this.clearIdleTimers()
      this.link = { wsDown: false, httpDown: false, offline: false }
      this.view = { ...this.view, attempt: 0 }
      result = await this.executeJob(job)
      return result
    } finally {
      request.cancelSignal?.removeEventListener('abort', cancel)
      if (this.active === job) this.afterJob(job, result)
      job.settle()
    }
  }

  async cancelJob(jobId: string): Promise<void> {
    for (const waiting of this.waiting) {
      if (waiting.request.jobId === jobId) waiting.abort.abort()
    }
    const job = this.active
    if (job) {
      if (job.request.jobId === jobId) {
        job.cancelRequested = true
        job.abort.abort()
        await job.done
      }
      return
    }
    // Not running here, but it may be the training left running on Colab when NAM-BOT last
    // closed: that one is stopped now instead of when the wait for its job runs out.
    await this.startup
    if (this.disposed || this.active || this.persisted.job?.jobId !== jobId) {
      return
    }
    if (!this.session && this.persisted.runtime) {
      await this.adoptSavedRuntime()
    }
    await this.abandonSavedJob()
  }

  async releaseRuntime(): Promise<void> {
    for (const waiting of this.waiting) waiting.abort.abort()
    const job = this.active
    if (job) {
      job.cancelRequested = true
      job.skipCleanup = true
      job.abort.abort()
      await job.done
    }
    await this.releaseSession()
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const waiting of this.waiting) waiting.abort.abort()
    this.auth.cancelSignIn()
    this.clearIdleTimers()
    this.clearLeftoverTimer()
    const job = this.active
    if (this.settings.releaseOnQuit) {
      await this.releaseRuntime()
    } else {
      if (job) {
        if (!job.cancelRequested) {
          // Training keeps running on Colab; the saved state lets the next start re-attach.
          job.detach = true
          job.skipCleanup = true
          job.abort.abort()
        }
        // A job the user already stopped is not left training: its stop finishes first.
        await job.done
      }
      if (this.persisted.job === null && (this.session || this.hasLeftovers())) {
        // Nothing trains on it. A closed app cannot use an idle GPU, and on a paid plan it only
        // costs units: "release on quit" off keeps a run that is training, nothing else.
        await this.releaseSession()
      } else {
        this.session?.holdAbort?.abort()
        this.save()
      }
    }
    this.statusListeners.clear()
  }

  // -------------------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------------------

  private runtimeInfo(session: Session | null = this.session): ColabRuntimeInfo | null {
    return session ? { id: session.name, gpu: session.gpu, startedAt: iso(session.startedAt) } : null
  }

  private buildStatus(): ColabSessionStatus {
    let { phase, message, guidance } = this.view
    const working = phase === 'training' || phase === 'preparing' || phase === 'downloading' || phase === 'starting-runtime'
    if (this.active && this.link.offline && phase !== 'waiting-for-capacity') {
      guidance = networkOfflineGuidance(phase === 'training')
      phase = working ? 'reconnecting' : phase
      message = 'This computer is offline; NAM-BOT reconnects as soon as the connection is back.'
    } else if (this.active && phase === 'starting-runtime' && !this.active.cellStarted) {
      // A runtime that was just assigned answers HTTP 503 for a few seconds while its Jupyter
      // server comes up (seen on real Colab). That is part of starting, not a lost connection.
    } else if (this.active && working && (this.link.httpDown || (this.link.wsDown && phase === 'training'))) {
      const training = phase === 'training'
      phase = 'reconnecting'
      message = training
        ? 'Reconnecting to the Colab GPU; training keeps running there.'
        : 'Reconnecting to the Colab GPU; NAM-BOT carries on where it stopped.'
      guidance = reconnectingGuidance(training)
    }
    return {
      phase,
      jobId: this.view.jobId,
      ...(!this.active && this.hasUnconfirmedRelease() ? { cleanupPending: true } : {}),
      ...(this.persisted.pendingCreate?.jobId ? { pendingAllocationJobId: this.persisted.pendingCreate.jobId } : {}),
      runtime: phase === 'requesting-runtime' ? null : this.runtimeInfo(),
      message,
      guidance,
      nextRetryAt: this.view.nextRetryAt,
      attempt: this.view.attempt,
      reconnectCount: this.active?.reconnectCount ?? 0,
      warmUntil: this.view.warmUntil,
      updatedAt: iso(this.clock.now())
    }
  }

  private publish(): void {
    const next = this.buildStatus()
    const previous = this.status
    if (JSON.stringify({ ...next, updatedAt: '' }) === JSON.stringify({ ...previous, updatedAt: '' })) {
      return
    }
    this.status = next
    for (const listener of [...this.statusListeners]) {
      try {
        listener(next)
      } catch (error) {
        this.log.warn('Colab status listener failed:', describeError(error))
      }
    }
  }

  private setView(patch: Partial<StatusView>): void {
    this.view = { ...this.view, ...patch }
    this.publish()
  }

  private setLink(patch: Partial<{ wsDown: boolean; httpDown: boolean; offline: boolean }>): void {
    this.link = { ...this.link, ...patch }
    this.publish()
  }

  private jobView(job: JobRun, phase: ColabSessionPhase, message: string, guidance?: ColabGuidance | null): void {
    this.setView({
      phase,
      jobId: job.request.jobId,
      message,
      guidance: guidance === undefined ? this.standingGuidance(job) : guidance,
      nextRetryAt: null,
      warmUntil: null
    })
  }

  private standingGuidance(job: JobRun): ColabGuidance | null {
    return job.restartGuidance ?? trainingGuidance(this.auth.getTier())
  }

  private guardHandlers(handlers: ColabJobHandlers): ColabJobHandlers {
    const guard = <A extends unknown[]>(name: string, fn: ((...args: A) => void) | undefined): ((...args: A) => void) => (...args: A): void => {
      try {
        fn?.(...args)
      } catch (error) {
        this.log.warn(`Colab job handler ${name} failed:`, describeError(error))
      }
    }
    return {
      onTerminalData: guard('onTerminalData', handlers.onTerminalData),
      onLog: guard('onLog', handlers.onLog),
      onStarted: guard('onStarted', handlers.onStarted),
      onEpochProgress: guard('onEpochProgress', handlers.onEpochProgress),
      onLatencyAnalysis: guard('onLatencyAnalysis', handlers.onLatencyAnalysis),
      onRestarted: guard('onRestarted', handlers.onRestarted)
    }
  }

  // -------------------------------------------------------------------------------------
  // Saved state, startup, leftovers
  // -------------------------------------------------------------------------------------

  private loadState(): PersistedState {
    try {
      return parseState(this.deps.stateStore.load())
    } catch (error) {
      this.log.warn('Could not read the Colab session state:', describeError(error))
      return emptyState()
    }
  }

  private save(): boolean {
    try {
      if (this.deps.pool) this.deps.pool.save()
      else this.deps.stateStore.save(JSON.stringify(this.persisted))
      return true
    } catch (error) {
      this.log.warn('Could not save the Colab session state:', describeError(error))
      return false
    }
  }

  private saveRuntime(session: Session): void {
    if (this.persisted.pendingCreate?.name === session.name) this.persisted.pendingCreate = null
    this.persisted.runtime = {
      name: session.name,
      gpu: session.gpu,
      spec: session.spec,
      startedAt: iso(session.startedAt),
      kernelId: session.kernelId,
      installedSpec: session.installedSpec
    }
    this.save()
  }

  private persistProgress(job: JobRun, force = false): void {
    const now = this.clock.now()
    if (!job.cellStarted || (!force && now - job.lastPersistAt < this.timings.progressPersistMs)) {
      return
    }
    job.lastPersistAt = now
    this.persisted.job = {
      jobId: job.request.jobId,
      logOffset: job.logOffset,
      esrOffset: job.esrOffset,
      startedAt: iso(job.startedAt),
      restartCount: job.restartCount
    }
    this.save()
  }

  private forgetRuntimeName(name: string): void {
    this.persisted.lateCreates = this.persisted.lateCreates.filter(entry => entry.name !== name)
    if (this.persisted.pendingCreate?.name === name) this.persisted.pendingCreate = null
    this.persisted.knownRuntimes = this.persisted.knownRuntimes.filter((entry) => entry !== name)
    if (this.persisted.runtime?.name === name) {
      this.persisted.runtime = null
      this.persisted.job = null
    }
    this.save()
  }

  /** Calls the API; an HTTP 401 gets one retry with a freshly refreshed token. */
  private async callApi<T>(call: () => Promise<T>): Promise<T> {
    const generation = this.auth.getGeneration()
    try {
      return await call()
    } catch (error) {
      if (generation !== this.auth.getGeneration() || !(error instanceof ColabApiError) || classifyColabError(error) !== 'auth') {
        throw error
      }
      this.auth.invalidateAccessToken()
      try {
        return await call()
      } catch (second) {
        if (generation === this.auth.getGeneration() && second instanceof ColabApiError && classifyColabError(second) === 'auth') {
          this.auth.requireReauth()
          throw new ColabAuthError('Google no longer accepts the saved sign-in', true)
        }
        throw second
      }
    }
  }

  private async initialize(): Promise<void> {
    if (!this.auth.isSignedIn() || this.disposed) {
      return
    }
    if (this.policy === this.persisted) void this.auth.refreshTier()
    if (!this.ownsAccount()) return
    // Bind legacy records before a sign-in can race the first lookup.
    if (this.persisted.knownRuntimes.length && !this.persisted.ownerAccount) {
      this.persisted.ownerAccount = this.persisted.pendingCreate?.account ?? this.persisted.cooldownAccount ??
        accountFingerprint(this.auth.getAccountEmail()) ?? undefined
      this.save()
      if (!this.ownsAccount()) return
    }
    try {
      await this.checkLateCreates()
      await this.cleanupOrphans()
      if (!this.active) {
        await this.adoptSavedRuntime()
      }
    } finally {
      if (!this.active && this.hasUnconfirmedRelease()) this.showPendingRelease()
      else this.publish()
      this.scheduleLeftoverCheck()
    }
  }

  ownsAccount(): boolean {
    return !this.persisted.knownRuntimes.length || !this.persisted.ownerAccount ||
      this.persisted.ownerAccount === accountFingerprint(this.auth.getAccountEmail())
  }

  private showPendingRelease(): void {
    this.setView({ phase: 'error', jobId: null, guidance: null, nextRetryAt: null, warmUntil: null, attempt: 0,
      message: 'Colab GPU release is unconfirmed. NAM-BOT could not confirm deletion and will retry. Check Runtime → Manage sessions in Colab.' })
  }

  private clearLeftoverTimer(): void {
    if (this.leftoverTimer !== null) this.clock.clearTimeout(this.leftoverTimer)
    this.leftoverTimer = null
    this.leftoverFailures = 0
  }

  /** True while Colab may still hold a runtime of ours that this engine is not attached to. */
  private hasLeftovers(): boolean {
    return (!!this.persisted.runtime && !this.session) || this.hasUnconfirmedRelease()
  }

  /** An acknowledged deletion is not proof that Google stopped charging for the runtime. */
  hasUnconfirmedRelease(): boolean {
    const kept = this.session?.name ?? this.persisted.runtime?.name ?? null
    return this.persisted.knownRuntimes.some((name) => name !== kept && name !== this.creating &&
      !this.persisted.lateCreates.some(entry => entry.name === name))
  }

  /**
   * A saved runtime that could not be reached (offline at startup) or deleted (a failed
   * release) is looked at again by itself, so none stays assigned on Google unnoticed until
   * the next app start. Only reads and deletes of our own runtimes; never a creation.
   */
  private scheduleLeftoverCheck(): void {
    if (this.disposed || this.leftoverTimer !== null || (!this.hasLeftovers() && !this.persisted.lateCreates.length)) {
      return
    }
    const steps = this.timings.leftoverRetryMs
    const delay = steps[Math.min(this.leftoverFailures, steps.length - 1)] ?? 60_000
    this.leftoverTimer = this.clock.setTimeout(() => {
      this.leftoverTimer = null
      void this.checkLeftovers()
    }, delay)
  }

  private async checkLeftovers(): Promise<void> {
    await this.startup
    const auth = this.auth.getState()
    if (this.disposed || !this.auth.isSignedIn() || !this.ownsAccount() || (auth.status === 'error' && auth.needsReauth)) {
      // Signed out, or Google wants a new sign-in: the next sign-in looks again.
      return
    }
    // A running job adopts or replaces the saved runtime itself; a release in flight owns its own.
    // Looking again right after either is not a failed attempt, so it does not slow the next look.
    await this.checkLateCreates()
    if (!this.active && !this.releasing) {
      const pending = this.hasUnconfirmedRelease()
      try {
        await this.cleanupOrphans()
        if (pending && !this.hasUnconfirmedRelease()) {
          this.clearSettledProblem()
          this.publish()
        }
        if (!this.active && !this.session) {
          await this.adoptSavedRuntime()
        }
      } catch (error) {
        this.log.warn('Could not look for a Colab runtime left behind:', describeError(error))
      }
      this.leftoverFailures = this.hasLeftovers() || this.persisted.lateCreates.length ? this.leftoverFailures + 1 : 0
    }
    this.scheduleLeftoverCheck()
  }

  /** These reconciled IDs no longer block dispatch, but may still appear late. */
  private async checkLateCreates(): Promise<void> {
    const generation = this.auth.getGeneration()
    for (const entry of this.persisted.lateCreates) {
      const owned = (): boolean => this.auth.isSignedIn() && generation === this.auth.getGeneration() &&
        this.ownsAccount() && this.persisted.lateCreates.includes(entry) &&
        (!entry.account || entry.account === accountFingerprint(this.auth.getAccountEmail()))
      if (!owned()) continue
      try {
        const runtime = await this.callApi(() => this.api.getRuntime(entry.name))
        if (owned() && runtime.name === entry.name) {
          // It really was allocated. Restore the release barrier before trying
          // to delete it, even if Google goes offline during that request.
          this.countAllocation(entry)
          this.persisted.lateCreates = this.persisted.lateCreates.filter(item => item !== entry)
          this.save()
          if (!this.active) this.showPendingRelease()
          try {
            await this.callApi(() => this.api.deleteRuntime(entry.name))
            if (this.ownsAccount() && generation === this.auth.getGeneration() && await this.confirmGone(entry.name) &&
              this.ownsAccount() && generation === this.auth.getGeneration()) this.forgetRuntimeName(entry.name)
          } finally {
            this.clearSettledProblem()
            this.publish()
          }
        }
      } catch (error) {
        if (owned() && error instanceof ColabApiError && error.status === 404 && this.clock.now() >= entry.until) {
          this.forgetRuntimeName(entry.name)
        }
      }
    }
  }

  private recordLateRefusal(error: ColabApiError, attempt: number): void {
    const problem = classifyColabError(error)
    const now = this.clock.now()
    if (problem === 'blocked') {
      this.policy.blockedAt = iso(now)
      this.policy.refusal = null
    } else if (problem === 'too-many' || problem === 'quota' || problem === 'capacity' || problem === 'rate-limit') {
      const kind = problem === 'too-many' ? 'runtimes-in-use' : problem
      this.policy.refusal = { kind, attempt, at: now, retryAt: now + refusalRetryDelayMs(kind, attempt, this.timings) }
    }
  }

  /** Count Google's allocation, even when the user canceled or admission changed.
   * The marker and timestamp are saved together before cleanup can be retried. */
  private countAllocation(request: { counted?: boolean }): void {
    if (request.counted) return
    request.counted = true
    this.policy.createTimes.push(this.clock.now())
    this.save()
  }

  private cleanupPendingCreate(): Promise<void> {
    const pending = this.persisted.pendingCreate
    if (!pending || this.creating === pending.name || this.session?.name === pending.name) return Promise.resolve()
    if (!this.pendingCleanup) {
      this.pendingCleanup = this.checkPendingCreate(pending).catch((error: unknown) => {
        this.log.warn('Could not confirm cleanup of a pending Colab GPU:', describeError(error))
      }).finally(() => { this.pendingCleanup = null })
    }
    return this.pendingCleanup
  }

  private async checkPendingCreate(pending: PendingCreate): Promise<void> {
    const { name, account, operation } = pending
    const generation = this.auth.getGeneration()
    const owned = (): boolean => generation === this.auth.getGeneration() && this.ownsAccount() &&
      this.persisted.pendingCreate === pending && this.auth.isSignedIn()
      && (!account || account === accountFingerprint(this.auth.getAccountEmail()))
    if (!owned()) return
    if (!pending.observed && operation) {
      try {
        const result = await this.callApi(() => this.api.getOperation(operation))
        if (!owned() || result.name !== operation || !result.done) return
        if (result.error) {
          this.recordLateRefusal(new ColabApiError(result.error.message, result.error.code,
            extractErrorReason(result.error.details)), pending.attempt ?? 1)
          this.forgetRuntimeName(name)
          return
        }
        if (result.response?.name && result.response.name !== name) return
        if (result.response?.name === name) this.countAllocation(pending)
      } catch (error) {
        // The operation record may have expired. Look only for our exact runtime ID.
        if (!(error instanceof ColabApiError && error.status === 404)) throw error
      }
    }
    if (!owned()) return
    try {
      const runtime = await this.callApi(() => this.api.getRuntime(name))
      if (!owned() || runtime.name !== name) return
      pending.observed = true
      this.countAllocation(pending)
      this.save()
      await this.callApi(() => this.api.deleteRuntime(name))
      // A delete acknowledgement can precede actual release.
      if (owned()) await this.callApi(() => this.api.getRuntime(name))
    } catch (error) {
      if (!(error instanceof ColabApiError && error.status === 404)) throw error
      if (!owned()) return
      if (pending.observed) {
        this.forgetRuntimeName(name)
      } else {
        // A lost POST response or a completed operation without a visible
        // runtime is ambiguous. An operation still running returned above.
        const now = this.clock.now()
        if (pending.firstMissingAt === undefined) {
          pending.firstMissingAt = now
          this.save()
        } else if (now - pending.firstMissingAt >= 15 * 60_000) {
          const listed = await this.callApi(() => this.api.listRuntimes())
          if (!owned() || listed.some(runtime => runtime.name === name)) return
          this.persisted.lateCreates.push({ name, account, until: now + 24 * 60 * 60_000, counted: pending.counted })
          this.persisted.pendingCreate = null
          this.save()
        }
      }
    }
  }

  /** Deletes runtimes this installation created earlier and no longer uses (crash leftovers). */
  private async cleanupOrphans(): Promise<number> {
    await this.cleanupPendingCreate()
    const generation = this.auth.getGeneration()
    const owned = (): boolean => generation === this.auth.getGeneration() && this.ownsAccount() && this.auth.isSignedIn()
    if (!owned()) return 0
    const keep = new Set<string>()
    for (const entry of this.persisted.lateCreates) keep.add(entry.name)
    if (this.persisted.pendingCreate) keep.add(this.persisted.pendingCreate.name)
    if (this.session) keep.add(this.session.name)
    if (this.persisted.runtime) keep.add(this.persisted.runtime.name)
    if (this.creating) keep.add(this.creating)
    const candidates = this.persisted.knownRuntimes.filter((name) => !keep.has(name))
    if (candidates.length === 0) {
      return 0
    }
    // Only names this installation created are ever deleted, and only those Colab still lists.
    let listed: Set<string> | null = null
    try {
      listed = new Set((await this.callApi(() => this.api.listRuntimes())).map((runtime) => runtime.name))
    } catch (error) {
      this.log.warn('Could not list Colab runtimes to look for leftovers:', describeError(error))
      return 0
    }
    let removed = 0
    for (const name of candidates) {
      if (!owned() || !this.persisted.knownRuntimes.includes(name)) continue
      try {
        if (listed.has(name)) await this.callApi(() => this.api.deleteRuntime(name))
        if (!owned() || !await this.confirmGone(name) || !owned()) continue
        this.log.info('Removed a leftover Colab runtime from an earlier session', { name })
        this.forgetRuntimeName(name)
        if (listed.has(name)) removed += 1
      } catch (error) {
        this.log.warn('Could not remove a leftover Colab runtime yet:', describeError(error))
      }
    }
    return removed
  }

  /** Re-attaches to the runtime saved before a restart, when Colab still has it. */
  private adoptSavedRuntime(): Promise<Session | null> {
    if (!this.adopting) {
      this.adopting = this.doAdoptSavedRuntime().finally(() => {
        this.adopting = null
      })
    }
    return this.adopting
  }

  private async doAdoptSavedRuntime(): Promise<Session | null> {
    const saved = this.persisted.runtime
    const generation = this.auth.getGeneration()
    const valid = (): boolean => generation === this.auth.getGeneration() && !this.deps.pool?.switchingAccount() &&
      this.auth.getState().status === 'signed-in' &&
      this.ownsAccount() && !this.disposed && !this.releasing && this.persisted.runtime === saved
    if (!saved || this.session || !valid()) {
      return this.session
    }
    let runtime: ColabRuntime
    try {
      runtime = await this.callApi(() => this.api.getRuntime(saved.name))
    } catch (error) {
      if (!valid()) return null
      if (classifyColabError(error) === 'not-found') {
        this.forgetRuntimeName(saved.name)
      } else {
        this.log.warn('Could not check the saved Colab runtime:', describeError(error))
      }
      return null
    }
    if (!valid() || this.session) {
      // Closed, signed out or replaced while Colab answered: nothing to attach to any more.
      return this.session
    }
    if (runtime.name !== saved.name || !runtime.connectionInfo) return null
    const startedAt = Date.parse(saved.startedAt)
    const session: Session = {
      name: saved.name,
      gpu: saved.gpu,
      spec: saved.spec,
      startedAt: Number.isFinite(startedAt) ? startedAt : this.clock.now(),
      transport: this.deps.createTransport(runtime),
      kernelId: saved.kernelId,
      installedSpec: saved.installedSpec,
      holdAbort: null,
      holdConnects: 0,
      gone: new AbortController(),
      checkingGone: false
    }
    this.session = session
    if (session.kernelId) {
      this.startHold(session)
    }
    this.log.info('Re-attached to the Colab runtime from the previous session', { name: session.name })
    if (!this.active && !this.disposed) {
      if (this.persisted.job) {
        this.startReattachGrace()
      } else {
        this.armKeepWarm(this.clock.now())
      }
    }
    return session
  }

  /** An outage, an incomplete response or a missing proxy is never permission to start another trainer. */
  private async waitForSavedRuntime(job: JobRun): Promise<void> {
    let failures = 0
    while (!this.session && this.persisted.runtime) {
      job.signal.throwIfAborted()
      if (!this.ownsAccount() || this.auth.getState().status !== 'signed-in') throw new UploadApprovalRequired()
      await this.untilCanceled(job, this.adoptSavedRuntime())
      if (!this.session && this.persisted.runtime) {
        this.jobView(job, 'reconnecting', 'Checking the previous Colab GPU. Check Runtime → Manage sessions in Colab if this continues.')
        await sleep(this.clock, this.backoff(++failures), job.signal)
      }
    }
    this.clearIdleTimers()
  }

  // -------------------------------------------------------------------------------------
  // Idle runtime: keep warm, health check, release
  // -------------------------------------------------------------------------------------

  /** A job can already be idle here while its promise is still settling in the pool. */
  hasWarmPriority(): boolean {
    return !!this.active || !!this.persisted.job || this.warmMode === 'extended'
  }

  private clearIdleTimers(): void {
    if (this.warmTimer !== null) this.clock.clearTimeout(this.warmTimer)
    if (this.healthTimer !== null) this.clock.clearTimeout(this.healthTimer)
    this.warmTimer = null
    this.healthTimer = null
    this.warmMode = null
  }

  private armKeepWarm(startedAt: number, guidance: ColabGuidance | null = null): void {
    this.clearIdleTimers()
    const minutes = this.policy.blockedAt || this.deps.pool?.spare() ? 0 : effectiveKeepWarmMinutes(this.settings, this.auth.getTier())
    const until = startedAt + (minutes > 0 ? minutes * 60_000 : this.timings.releaseGraceMs)
    const now = this.clock.now()
    this.warmStartedAt = startedAt
    this.warmMode = minutes > 0 ? 'extended' : 'handoff'
    this.setView({
      phase: 'keeping-warm',
      jobId: null,
      message: minutes > 0
        ? 'Keeping the Colab GPU ready so the next job starts at once.'
        : 'Releasing the Colab GPU unless another job starts right away.',
      guidance: guidance ?? this.view.guidance,
      nextRetryAt: null,
      attempt: 0,
      warmUntil: iso(until)
    })
    this.warmTimer = this.clock.setTimeout(() => {
      this.warmTimer = null
      if (!this.active) {
        void this.releaseSession()
      }
    }, Math.max(0, until - now))
    this.armHealthCheck()
  }

  private armHealthCheck(): void {
    this.healthTimer = this.clock.setTimeout(() => {
      this.healthTimer = null
      void this.checkIdleRuntime()
    }, this.timings.warmHealthCheckMs)
  }

  private async checkIdleRuntime(): Promise<void> {
    const session = this.session
    if (!session || this.active || this.warmTimer === null) {
      return
    }
    const verdict = await this.diagnose(session, null)
    if (this.session !== session || this.active || this.warmTimer === null) {
      return
    }
    if (verdict === 'gone') {
      this.clearIdleTimers()
      this.dropSession(session)
      this.setView({ phase: 'idle', jobId: null, message: 'Colab took the idle GPU back. The next job gets a new one.', guidance: null, warmUntil: null })
      return
    }
    this.armHealthCheck()
  }

  /** A training found running after a restart waits a while for its job to be run again. */
  private startReattachGrace(): void {
    this.clearIdleTimers()
    const until = this.clock.now() + this.timings.reattachGraceMs
    this.warmMode = 'reattach'
    this.setView({
      phase: 'keeping-warm',
      jobId: this.persisted.job?.jobId ?? null,
      message: this.persisted.job?.awaitingReauth
        ? 'Waiting to reconnect to the previous training. Check Runtime → Manage sessions in Colab if this continues.'
        : 'A training from before NAM-BOT closed is still running on Colab; waiting for its job to reconnect.',
      guidance: null,
      nextRetryAt: null,
      attempt: 0,
      warmUntil: this.persisted.job?.awaitingReauth ? null : iso(until)
    })
    if (this.persisted.job?.awaitingReauth) return
    this.warmTimer = this.clock.setTimeout(() => {
      this.warmTimer = null
      this.warmMode = null
      void this.abandonSavedJob()
    }, this.timings.reattachGraceMs)
  }

  private async abandonSavedJob(): Promise<void> {
    const session = this.session
    if (this.active || !this.persisted.job || !this.ownsAccount() || !this.auth.isSignedIn()) {
      return
    }
    if (!session) {
      await this.releaseSession()
      return
    }
    this.clearIdleTimers()
    this.log.info('The training left running on Colab was not picked up again; stopping it')
    await this.stopKernelWork(session)
    if (!this.ownsAccount()) return
    this.persisted.job = null
    this.save()
    if (this.active || this.disposed) {
      return
    }
    if (this.session === session) {
      this.armKeepWarm(this.clock.now())
    } else if (this.hasUnconfirmedRelease()) {
      this.showPendingRelease()
    } else if (!this.session) {
      this.setView({ phase: 'idle', jobId: null, message: 'No Colab GPU is in use.', guidance: null, nextRetryAt: null, attempt: 0, warmUntil: null })
    }
  }

  private dropSession(session: Session): void {
    session.holdAbort?.abort()
    // An uncertain stop already detached this session for release. A caller
    // unwinding its old work cannot turn that into a confirmed deletion.
    if (this.session !== session) return
    this.session = null
    this.forgetRuntimeName(session.name)
    this.setLink({ wsDown: false })
  }

  private async confirmGone(name: string): Promise<boolean> {
    try {
      await this.callApi(() => this.api.getRuntime(name))
      return false
    } catch (error) {
      return error instanceof ColabApiError && error.status === 404
    }
  }

  /** Record the release intent before the first DELETE so a restart never adopts it. */
  private async deleteOwnRuntime(name: string): Promise<boolean> {
    const generation = this.auth.getGeneration()
    const owned = (): boolean => this.auth.isSignedIn() && generation === this.auth.getGeneration() &&
      this.ownsAccount() && this.persisted.knownRuntimes.includes(name)
    if (!owned()) return false
    if (this.persisted.pendingCreate?.name === name) {
      await this.cleanupPendingCreate()
      return !this.persisted.pendingCreate
    }
    if (this.persisted.runtime?.name === name) {
      this.persisted.runtime = null
      this.persisted.job = null
      this.save()
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!owned()) return false
      try {
        await this.callApi(() => this.api.deleteRuntime(name))
        if (!owned() || !await this.confirmGone(name) || !owned()) return false
        this.forgetRuntimeName(name)
        return true
      } catch (error) {
        this.log.warn('Deleting the Colab runtime failed:', describeError(error))
        if (classifyColabError(error) === 'auth') {
          break
        }
        await sleep(this.clock, 2_000).catch(() => undefined)
      }
    }
    return false
  }

  private releaseSession(): Promise<void> {
    if (!this.releasing) {
      this.releasing = this.doReleaseSession().finally(() => {
        this.releasing = null
      })
    }
    return this.releasing
  }

  private async doReleaseSession(): Promise<void> {
    if (!this.ownsAccount()) return
    const session = this.session
    this.clearIdleTimers()
    if (!session) {
      if (!this.active && this.hasLeftovers()) {
        if (this.persisted.runtime) await this.deleteOwnRuntime(this.persisted.runtime.name)
        await this.cleanupOrphans()
        if (this.hasUnconfirmedRelease()) {
          this.showPendingRelease()
          this.scheduleLeftoverCheck()
          return
        }
      }
      if (!this.active) {
        this.setView({ phase: 'idle', jobId: null, warmUntil: null, nextRetryAt: null, attempt: 0 })
      }
      return
    }
    this.setView({ phase: 'releasing', jobId: null, message: 'Releasing the Colab GPU.', warmUntil: null, nextRetryAt: null, attempt: 0 })
    session.holdAbort?.abort()
    this.session = null
    const deleted = await this.deleteOwnRuntime(session.name)
    this.setLink({ wsDown: false, httpDown: false, offline: false })
    if (!this.active) {
      if (!deleted) this.showPendingRelease()
      else this.setView({ phase: 'idle', jobId: null, message: 'No Colab GPU is in use.', guidance: null })
    }
    this.scheduleLeftoverCheck()
  }

  private afterJob(job: JobRun, result: ColabJobResult | null): void {
    this.active = null
    this.link = { wsDown: false, httpDown: false, offline: false }
    if (job.detach) {
      this.persistProgress(job, true)
      return
    }
    if (this.persisted.runtime && this.persisted.job?.jobId === job.request.jobId && !job.cancelRequested &&
      (this.persisted.job.awaitingReauth || (!this.session && !job.verifiedReattachment))) {
      // Drop the old transport, never the assignment. A new sign-in must
      // verify ownership and reconnect before any idle-release timer can run.
      this.clearIdleTimers()
      this.session?.holdAbort?.abort()
      this.session = null
      this.scheduleLeftoverCheck()
      this.setView({ phase: 'reconnecting', jobId: job.request.jobId, warmUntil: null, guidance: result?.guidance ?? null,
        message: 'Sign in to the original Google account to reconnect. Training may still use compute units. Check Runtime → Manage sessions in Colab.' })
      return
    }
    this.persisted.job = null
    this.save()
    if (this.disposed) {
      return
    }
    const failed = result === null || result.outcome === 'failed'
    const guidance = result && result.outcome !== 'completed' ? result.guidance : null
    // A runtime this job could not delete (a failed create or release) is retried by itself.
    this.scheduleLeftoverCheck()
    if (this.session) {
      this.view = { ...this.view, guidance }
      this.armKeepWarm(this.clock.now(), guidance)
      return
    }
    if (this.hasUnconfirmedRelease()) {
      this.showPendingRelease()
      return
    }
    this.setView({
      phase: failed ? 'error' : 'idle',
      jobId: null,
      message: result && result.outcome !== 'completed' ? result.message : 'No Colab GPU is in use.',
      guidance,
      nextRetryAt: null,
      attempt: 0,
      warmUntil: null
    })
  }

  // -------------------------------------------------------------------------------------
  // The held websocket
  // -------------------------------------------------------------------------------------

  private startHold(session: Session): void {
    session.holdAbort?.abort()
    const kernelId = session.kernelId
    if (!kernelId) {
      return
    }
    const abort = new AbortController()
    session.holdAbort = abort
    session.holdConnects = 0
    session.transport.holdConnection(kernelId, abort.signal, (message, kind) => {
      this.onHoldEvent(session, abort, message, kind)
    }).catch((error: unknown) => {
      this.log.warn('The held Colab connection ended with an error:', describeError(error))
    })
  }

  private onHoldEvent(session: Session, abort: AbortController, message: string, kind: HoldEventKind | undefined): void {
    if (abort.signal.aborted || this.session !== session) {
      return
    }
    if (kind === 'connected') {
      session.holdConnects += 1
      if (session.holdConnects > 1) {
        this.log.info('Colab connection re-attached', { connects: session.holdConnects })
        if (this.active) {
          this.active.reconnectCount += 1
        }
      }
      this.setLink({ wsDown: false })
      return
    }
    if (kind === 'closed' || kind === 'failed') {
      this.log.info(`Colab connection dropped: ${message}`)
      this.setLink({ wsDown: true })
      void this.confirmRuntimeAfterDrop(session)
    }
  }

  /**
   * A dropped connection is the first sign of a runtime that is gone. On real Colab the
   * requests to such a runtime then hang until their time limits or answer 404, while the
   * API says "not found" at once: so Colab is asked right away instead of after failed reads.
   */
  private async confirmRuntimeAfterDrop(session: Session): Promise<void> {
    if (session.checkingGone || session.gone.signal.aborted || this.disposed) {
      return
    }
    if (!this.active) {
      await this.checkIdleRuntime()
      return
    }
    session.checkingGone = true
    try {
      const verdict = await this.diagnose(session, null)
      if (verdict === 'gone' && this.session === session && !session.gone.signal.aborted) {
        this.log.info('Colab no longer has the runtime whose connection dropped', { name: session.name })
        session.gone.abort()
      }
    } finally {
      session.checkingGone = false
    }
  }

  // -------------------------------------------------------------------------------------
  // Talking to a runtime that may be slow, offline or gone
  // -------------------------------------------------------------------------------------

  private backoff(failures: number): number {
    const steps = this.timings.reconnectBackoffMs
    return steps[Math.min(Math.max(failures, 1), steps.length) - 1]
  }

  private lostReason(session: Session): ColabJobRestartReason {
    const age = this.clock.now() - session.startedAt
    return age >= maxSessionMs(this.auth.getTier()) - 10 * 60_000 ? 'session-limit' : 'runtime-reclaimed'
  }

  /** After a failure: does Colab still have the runtime, and can we reach Colab at all? */
  private async diagnose(session: Session, error: unknown): Promise<Verdict> {
    if (error !== null && classifyColabError(error) === 'auth') {
      return 'auth'
    }
    try {
      const runtime = await this.callApi(() => this.api.getRuntime(session.name))
      return runtime.name === session.name && runtime.connectionInfo ? 'alive' : 'unreachable'
    } catch (probeError) {
      const kind = classifyColabError(probeError)
      if (kind === 'not-found') return 'gone'
      if (kind === 'auth') return 'auth'
      return kind === 'network' ? 'offline' : 'unreachable'
    }
  }

  /**
   * Runs one idempotent operation against the runtime. Waits through offline periods,
   * retries hiccups, and reports a reclaimed runtime as RuntimeLostError.
   */
  private async remote<T>(job: JobRun, session: Session, operation: () => Promise<T>, retry: 'bounded' | 'reattach' = 'bounded'): Promise<T> {
    let failures = 0
    for (;;) {
      job.signal.throwIfAborted()
      try {
        const value = await this.untilCanceled(job, operation(), session)
        if (failures > 0) {
          this.setLink({ httpDown: false, offline: false })
        }
        return value
      } catch (error) {
        if (job.signal.aborted || isCanceled(error)) {
          throw new CanceledError()
        }
        if (error instanceof RuntimeLostError || error instanceof JobFailure || error instanceof AccountBlockedError) {
          throw error
        }
        failures += 1
        const verdict = await this.diagnose(session, error)
        if (verdict === 'gone') {
          throw new RuntimeLostError(this.lostReason(session))
        }
        if (verdict === 'auth') {
          throw error instanceof ColabAuthError ? error : new ColabAuthError('Google no longer accepts the saved sign-in', true)
        }
        // Failing a reattachment clears saved progress and arms idle GPU release.
        // Keep probing with backoff until we have evidence, or the user stops it.
        if (retry === 'bounded' && verdict !== 'offline' && failures >= this.timings.maxRemoteRetries) {
          throw error
        }
        this.log.warn(`Colab runtime call failed (${verdict}); retrying:`, describeError(error))
        this.setLink({ httpDown: true, offline: verdict === 'offline' })
        await sleep(this.clock, this.backoff(failures), job.signal)
      }
    }
  }

  /**
   * The operation's result, or CanceledError as soon as the job is canceled. A call that is
   * still out then ends by itself (every network call has a time limit) and its result is dropped.
   */
  private untilCanceled<T>(job: JobRun, operation: Promise<T>, session?: Session): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new CanceledError())
      // The runtime is gone: a call that is still out to it has nothing left to wait for.
      const onGone = (): void => reject(new RuntimeLostError(session ? this.lostReason(session) : 'runtime-reclaimed'))
      if (job.signal.aborted) {
        operation.catch(() => undefined)
        onAbort()
        return
      }
      if (session?.gone.signal.aborted) {
        operation.catch(() => undefined)
        onGone()
        return
      }
      const release = (): void => {
        job.signal.removeEventListener('abort', onAbort)
        session?.gone.signal.removeEventListener('abort', onGone)
      }
      job.signal.addEventListener('abort', onAbort, { once: true })
      session?.gone.signal.addEventListener('abort', onGone, { once: true })
      operation.then((value) => {
        release()
        resolve(value)
      }, (error: unknown) => {
        release()
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }

  private async runCell(job: JobRun, session: Session, code: string, what: string): Promise<string> {
    let output = ''
    job.cellsRunning += 1
    try {
      const result = await this.remote(job, session, () => {
        output = ''
        return this.kernelOf(session).then((kernelId) => session.transport.execute(kernelId, code, {
          onOutput: (text) => {
            output += text
          }
        }, { timeoutMs: 20 * 60_000 }))
      })
      if (result.status !== 'ok') {
        const detail = result.evalue ?? output.trim().split('\n').slice(-3).join(' ')
        throw new JobFailure(`${what} failed on Colab${detail ? `: ${detail}` : '.'}`)
      }
      return output
    } finally {
      // Canceled mid-cell, the cell may still be running on the kernel: the count stays up so
      // the cleanup after the cancel interrupts it.
      if (!job.signal.aborted) {
        job.cellsRunning -= 1
      }
    }
  }

  private async kernelOf(session: Session): Promise<string> {
    if (!session.kernelId) {
      throw new Error('The Colab runtime has no kernel')
    }
    return session.kernelId
  }

  // -------------------------------------------------------------------------------------
  // Getting a runtime: waiting in line
  // -------------------------------------------------------------------------------------

  private canFallback(job: JobRun): boolean {
    if (job.request.resumePending || job.gpu || job.cellStarted || job.restartCount) return false
    if (job.request.mayUseLocalLane) {
      return job.request.mayUseLocalLane() || (this.settings.trainingLocation === 'colab' && this.settings.fallbackToLocal)
    }
    return job.request.localReady ? true : this.settings.fallbackToLocal
  }

  private canYieldToLocal(job: JobRun): boolean {
    return Boolean(job.request.localReady && (job.request.mayUseLocalLane?.() ?? true) && this.canFallback(job))
  }

  private refusalGuidance(kind: RefusalKind, gpu: string, retryAt: number, fallback: boolean): ColabGuidance {
    const minutes = Math.max(0, retryAt - this.clock.now()) / 60_000
    if (kind === 'runtimes-in-use') {
      return runtimesInUseGuidance(minutes, fallback)
    }
    return kind === 'capacity'
      ? capacityUnavailableGuidance(gpu, minutes, fallback)
      : quotaExhaustedGuidance(this.auth.getTier(), minutes, fallback)
  }

  private queueDeadline(startedAt: number): number | null {
    return this.settings.maxQueueWaitMinutes > 0 ? startedAt + this.settings.maxQueueWaitMinutes * 60_000 : null
  }

  /** Sleeps until the time, waking early (and returning) when the settings change. */
  private async sleepUntil(job: JobRun, time: number): Promise<void> {
    job.signal.throwIfAborted()
    const local = new AbortController()
    const wake = (): void => local.abort()
    const onJobAbort = (): void => local.abort()
    this.wakers.add(wake)
    job.signal.addEventListener('abort', onJobAbort, { once: true })
    try {
      await sleep(this.clock, time - this.clock.now(), local.signal)
    } catch (error) {
      if (job.signal.aborted || !isCanceled(error)) {
        throw new CanceledError()
      }
    } finally {
      this.wakers.delete(wake)
      job.signal.removeEventListener('abort', onJobAbort)
    }
  }

  /** Waits out a refusal. Throws GaveUpWaitingError when the wait limit comes first. */
  private async waitOutRefusal(job: JobRun, refusal: PersistedRefusal, gpu: string, startedAt: number): Promise<void> {
    for (;;) {
      job.signal.throwIfAborted()
      const now = this.clock.now()
      const deadline = this.queueDeadline(startedAt)
      if (now >= refusal.retryAt) {
        return
      }
      if (deadline !== null && now >= deadline) {
        throw new GaveUpWaitingError(refusal.kind, now - startedAt)
      }
      const target = deadline !== null ? Math.min(refusal.retryAt, deadline) : refusal.retryAt
      const givingUpFirst = target < refusal.retryAt
      this.setView({
        phase: 'waiting-for-capacity',
        jobId: job.request.jobId,
        message: this.canYieldToLocal(job)
          ? 'Waiting for a GPU. This job can train here if this computer becomes free first.'
          : givingUpFirst
          ? (this.canFallback(job)
              ? 'Colab has no GPU for this account yet; the job trains on this computer when the wait limit is reached.'
              : 'Colab has no GPU for this account yet; waiting until the wait limit.')
          : (refusal.kind === 'capacity'
              ? `Colab has no ${gpu} GPU free right now; NAM-BOT asks again automatically.`
              : refusal.kind === 'runtimes-in-use'
                ? 'Another Colab session is using this account\'s allowance; NAM-BOT asks again automatically.'
                : 'Colab is making this account wait for a GPU; NAM-BOT asks again automatically.'),
        guidance: this.refusalGuidance(refusal.kind, gpu, refusal.retryAt, this.canFallback(job)),
        nextRetryAt: iso(target),
        attempt: refusal.attempt,
        warmUntil: null
      })
      await this.sleepUntil(job, target)
    }
  }

  private async paceCreates(job: JobRun): Promise<void> {
    for (;;) {
      const now = this.clock.now()
      this.policy.createTimes = this.policy.createTimes.filter((time) => now - time < this.timings.createWindowMs)
      const allowedAt = nextCreateAllowedAt(this.policy.createTimes, now, this.timings)
      if (allowedAt <= now) {
        return
      }
      this.setView({
        phase: 'waiting-for-capacity',
        jobId: job.request.jobId,
        message: 'NAM-BOT started several Colab GPUs in a short time and is pausing before asking for another one.',
        guidance: quotaExhaustedGuidance(this.auth.getTier(), (allowedAt - now) / 60_000, this.canFallback(job)),
        nextRetryAt: iso(allowedAt),
        warmUntil: null
      })
      job.handlers.onLog('Pausing before asking Colab for another GPU, so the account is not locked out for asking too often.')
      await this.sleepUntil(job, allowedAt)
      job.signal.throwIfAborted()
    }
  }

  private async waitForOnline(job: JobRun): Promise<ColabRuntimeSpec[]> {
    let failures = 0
    for (;;) {
      job.signal.throwIfAborted()
      try {
        const specs = await this.callApi(() => this.api.listRuntimeSpecs())
        this.setLink({ offline: false, httpDown: false })
        return specs
      } catch (error) {
        const kind = classifyColabError(error)
        if (kind === 'auth') {
          throw error
        }
        failures += 1
        if (kind !== 'network' && failures >= this.timings.maxRemoteRetries) {
          throw error
        }
        this.setLink({ offline: kind === 'network' })
        await sleep(this.clock, this.backoff(failures), job.signal)
      }
    }
  }

  private yieldIfLocalReady(job: JobRun): void {
    if (job.request.localReady?.aborted && this.canYieldToLocal(job)) job.abort.abort(job.request.localReady)
  }

  /** A failed poll can be followed by a definitive refusal during cleanup. */
  private currentRefusal(): PersistedRefusal | null {
    if (this.policy.blockedAt !== null) throw new AccountBlockedError()
    const refusal = this.policy.refusal
    return refusal && refusal.retryAt > this.clock.now() ? refusal : null
  }

  private async tryCreate(job: JobRun, spec: ColabRuntimeSpecKey, attempt: number, refusalAttempt: number): Promise<CreateAttempt> {
    this.yieldIfLocalReady(job)
    job.signal.throwIfAborted()
    if (this.persisted.pendingCreate) {
      await this.cleanupPendingCreate()
      job.signal.throwIfAborted()
      if (this.persisted.pendingCreate) {
        throw new JobFailure('The previous Colab GPU request is still unresolved. Check Manage sessions in Colab before retrying.')
      }
    }
    if (this.currentRefusal()) return { kind: 'retry' }
    this.checkAllocation(job)
    const runtimeId = createRuntimeId()
    const name = `runtimes/${runtimeId}`
    // Ownership must survive even a crash between Google's acceptance and the first response.
    const pending: PendingCreate = {
      name, jobId: job.request.jobId, attempt: refusalAttempt, account: accountFingerprint(this.auth.getAccountEmail()), operation: null, observed: false
    }
    this.creating = name
    this.persisted.ownerAccount = pending.account ?? undefined
    this.persisted.knownRuntimes.push(name)
    this.persisted.pendingCreate = pending
    if (!this.save()) {
      this.creating = null
      this.forgetRuntimeName(name)
      throw new JobFailure('Could not save the Colab GPU request on this computer. No GPU was requested.')
    }
    this.setView({
      phase: 'requesting-runtime',
      jobId: job.request.jobId,
      message: `Asking Colab for a ${gpuLabel(spec)} GPU.`,
      guidance: this.standingGuidance(job),
      nextRetryAt: null,
      attempt,
      warmUntil: null
    })
    let submitted = false
    let accepted = false
    let refused = false
    try {
      const runtime = await this.callApi(() => {
        this.checkUploadAccount(job)
        // A 401 while polling must not replay an already accepted creation.
        if (accepted) throw new ColabAuthError('Sign in again to check the pending Colab GPU.', true)
        return this.api.createRuntimeAndWait(spec, {
          runtimeId, signal: job.signal,
          beforeSubmit: () => {
            this.checkUploadAccount(job)
            this.checkAllocation(job)
            const now = this.clock.now()
            if (nextCreateAllowedAt(this.policy.createTimes, now, this.timings) > now) throw new AdmissionChanged()
            if (this.currentRefusal()) throw new JobFailure('Waiting for the Colab GPU cooldown.')
            submitted = true
          },
          onOperation: operation => {
            submitted = true
            accepted = true
            refused = operation.done && !!operation.error
            if (operation.done && !refused && operation.response?.name === name) this.countAllocation(pending)
            if (operation.name && operation.name !== pending.operation) {
              pending.operation = operation.name
              this.save()
            }
          }
        })
      })
      if (runtime.name !== name) throw new JobFailure('Colab returned an unexpected runtime ID.')
      pending.observed = true
      this.countAllocation(pending)
      this.save()
      job.signal.throwIfAborted()
      if (this.deps.pool?.allocationBlocked()) throw new AdmissionChanged()
      return { kind: 'created', runtime }
    } catch (error) {
      this.creating = null
      const problem = classifyColabError(error)
      const denied = refused || (!accepted && (error instanceof ColabAuthError || (error instanceof ColabApiError &&
        ([400, 401, 403, 404, 429].includes(error.status) || ['blocked', 'quota', 'capacity', 'rate-limit', 'too-many'].includes(problem)))))
      if (denied && job.signal.aborted && error instanceof ColabApiError) this.recordLateRefusal(error, refusalAttempt)
      if (!submitted || denied) this.forgetRuntimeName(name)
      else await this.cleanupPendingCreate()
      if (error instanceof DeferredAllocation || error instanceof AdmissionChanged) throw error
      if (job.signal.aborted || isCanceled(error)) {
        throw new CanceledError()
      }
      this.log.info(`Colab did not create a runtime (${problem}):`, describeError(error))
      if (this.persisted.pendingCreate) {
        throw new JobFailure('Could not confirm the Colab GPU request. NAM-BOT will keep checking before requesting another GPU.')
      }
      if (this.currentRefusal()) return { kind: 'retry' }
      if (problem === 'blocked') {
        this.policy.blockedAt = iso(this.clock.now())
        this.policy.refusal = null
        this.save()
        throw new AccountBlockedError()
      }
      if (problem === 'quota' || problem === 'capacity' || problem === 'rate-limit' || problem === 'too-many') {
        // Google: a refused creation created nothing.
        return { kind: 'refused', problem }
      }
      if (problem === 'auth') {
        throw error
      }
      if (problem === 'network') {
        this.yieldIfLocalReady(job)
        if (!submitted) await sleep(this.clock, this.backoff(1), job.signal)
        return { kind: 'retry' }
      }
      throw new JobFailure(`Colab could not start a GPU: ${describeError(error)}`)
    }
  }

  private checkAllocation(job: JobRun): void {
    if (!job.gpu && !job.request.resumePending && this.deps.pool?.deferAllocation()) throw new DeferredAllocation()
    if (this.deps.pool?.allocationBlocked()) throw new AdmissionChanged()
  }

  private async acquireRuntime(job: JobRun): Promise<{ runtime: ColabRuntime; spec: ColabRuntimeSpecKey }> {
    const startedAt = this.clock.now()
    this.jobView(job, 'requesting-runtime', 'Checking which Colab GPUs this account can use.')
    let lastGpu = 'Colab'
    // A deferred second slot can retry from a new queue attempt (or after
    // restarting the app). Preserve Google's rate-limit backoff across both.
    let consecutive = this.policy.refusal?.kind === 'rate-limit' ? this.policy.refusal.attempt : 0
    let cleanedUp = false
    let attempt = 0
    for (;;) {
      this.checkAllocation(job)
      const refusal = this.currentRefusal()
      if (refusal) {
        if (!attempt) job.handlers.onLog('Colab refused a GPU a short while ago; waiting before asking again.')
        consecutive = refusal.attempt
        attempt = Math.max(attempt, consecutive)
        await this.waitOutRefusal(job, refusal, lastGpu, startedAt)
        continue
      }
      await this.paceCreates(job)
      const specs = await this.waitForOnline(job)
      job.signal.throwIfAborted()
      const preference = this.settings.preferredGpu
      const candidates = resolveGpuCandidates(specs, preference)
      if (!candidates.length) {
        // Eligibility is for new allocations. A healthy GPU can still take
        // this job when it finishes; avoid re-probing for each queued job.
        if (!job.gpu && !job.request.resumePending && this.deps.pool?.hasOtherRuntime()) {
          const now = this.clock.now()
          this.policy.refusal = { kind: 'capacity', at: now, attempt: 1, retryAt: now + this.timings.refusalRetryMs }
          this.save()
          throw new DeferredAllocation()
        }
        throw new NoEligibleGpuError('No eligible Colab GPU for this selection. Check the GPU options in Settings.')
      }
      lastGpu = gpuLabel(candidates[0])
      attempt += 1
      let problem: RefusalKind = 'capacity'
      let again = false
      for (let index = 0; index < candidates.length; index += 1) {
        if (this.settings.preferredGpu !== preference) {
          again = true
          break
        }
        const result = await this.tryCreate(job, candidates[index], attempt, consecutive + 1)
        if (result.kind === 'created') {
          this.policy.refusal = null
          this.save()
          job.queueWaitMs += this.clock.now() - startedAt
          return { runtime: result.runtime, spec: candidates[index] }
        }
        if (result.kind === 'retry') {
          again = true
          break
        }
        if (result.problem === 'too-many') {
          // Google: free a runtime you created yourself. Only if one of ours was actually
          // released is it worth asking again at once; otherwise the sessions are the user's.
          const released = cleanedUp ? 0 : await this.cleanupOrphans()
          cleanedUp = true
          if (released > 0) {
            job.handlers.onLog('Released a Colab GPU left over from an earlier NAM-BOT session; asking again.')
            again = true
          } else {
            problem = 'runtimes-in-use'
          }
          break
        }
        problem = result.problem
        if (problem === 'capacity' && index < candidates.length - 1) {
          job.handlers.onLog(`Colab has no ${gpuLabel(candidates[index])} GPU free; trying ${gpuLabel(candidates[index + 1])} instead.`)
          continue
        }
        break
      }
      if (again) {
        this.yieldIfLocalReady(job)
        job.signal.throwIfAborted()
        continue
      }
      consecutive += 1
      const kind: RefusalKind = problem
      const now = this.clock.now()
      const retryAt = now + refusalRetryDelayMs(kind, consecutive, this.timings)
      this.policy.refusal = { at: now, kind, retryAt, attempt: consecutive }
      this.save()
      this.yieldIfLocalReady(job)
      job.signal.throwIfAborted()
      this.checkAllocation(job)
      const deadline = this.queueDeadline(startedAt)
      if (deadline !== null && now >= deadline) {
        throw new GaveUpWaitingError(kind, now - startedAt)
      }
      const minutes = Math.round((retryAt - now) / 60_000)
      job.handlers.onLog(kind === 'capacity'
        ? `Colab has no ${gpuLabel(candidates[0])} GPU free right now. NAM-BOT keeps the job in line and asks again in ${minutes} minutes.`
        : kind === 'runtimes-in-use'
          ? `This Google account already has as many Colab sessions open as Colab allows. NAM-BOT asks again in ${minutes} minutes.`
          : `Colab is not giving this account a GPU right now. NAM-BOT keeps the job in line and asks again in ${minutes} minutes.`)
    }
  }

  private async openSession(job: JobRun, runtime: ColabRuntime, spec: ColabRuntimeSpecKey): Promise<Session> {
    const session: Session = {
      name: runtime.name,
      gpu: gpuLabel(spec),
      spec,
      startedAt: this.clock.now(),
      transport: this.deps.createTransport(runtime),
      kernelId: null,
      installedSpec: null,
      holdAbort: null,
      holdConnects: 0,
      gone: new AbortController(),
      checkingGone: false
    }
    this.session = session
    this.saveRuntime(session)
    this.creating = null
    this.jobView(job, 'starting-runtime', `Colab assigned a ${session.gpu} GPU; starting it.`)
    job.handlers.onLog(`Colab assigned a ${session.gpu} GPU.`)
    try {
      await this.remote(job, session, () => session.transport.waitForServer())
      await this.ensureKernel(job, session)
      return session
    } catch (error) {
      if (error instanceof RuntimeLostError) {
        this.dropSession(session)
      } else {
        // A half-started runtime is not left behind.
        session.holdAbort?.abort()
        this.session = null
        await this.deleteOwnRuntime(session.name)
      }
      throw error
    }
  }

  private async ensureKernel(job: JobRun, session: Session): Promise<void> {
    if (session.kernelId) {
      return
    }
    session.kernelId = await this.remote(job, session, () => {
      this.checkUploadAccount(job)
      return session.transport.createKernel()
    })
    this.saveRuntime(session)
    this.startHold(session)
  }

  private async ensureSession(job: JobRun, startingFresh: boolean): Promise<Session> {
    if (this.releasing) {
      await this.releasing
    }
    if (!this.session && this.persisted.runtime) {
      await this.waitForSavedRuntime(job)
    }
    let session = this.session
    if (session) {
      const verifying = startingFresh && !job.gpu
      this.jobView(job, verifying ? 'requesting-runtime' : 'starting-runtime', 'Checking the Colab GPU from the previous job.')
      const current = session
      const ready = verifying ? job.request.localReady : undefined
      const yieldToLocal = (): void => this.yieldIfLocalReady(job)
      ready?.addEventListener('abort', yieldToLocal, { once: true })
      if (ready?.aborted) yieldToLocal()
      try {
        await this.remote(job, current, async () => {
          const verdict = await this.diagnose(current, null)
          if (verdict === 'gone') throw new RuntimeLostError('runtime-reclaimed')
          if (verdict === 'auth') throw new ColabAuthError('Sign in again to verify the Colab GPU.', true)
          if (verdict !== 'alive') throw new Error(`Colab is not reachable (${verdict})`)
        }, startingFresh ? 'bounded' : 'reattach')
      } catch (error) {
        if (!(error instanceof RuntimeLostError)) {
          throw error
        }
        job.handlers.onLog('Colab took the idle GPU back in the meantime; asking for a new one.')
        this.dropSession(current)
        session = null
      } finally {
        ready?.removeEventListener('abort', yieldToLocal)
      }
    }
    if (session && startingFresh) {
      const remaining = session.startedAt + maxSessionMs(this.auth.getTier()) - this.clock.now()
      if (remaining < this.timings.minRemainingForNewJobMs) {
        job.handlers.onLog('This Colab session is close to its time limit, so NAM-BOT gets a fresh GPU for this job.')
        await this.releaseSession()
        session = null
      }
    }
    if (session && startingFresh) {
      this.checkUploadAccount(job)
      this.yieldIfLocalReady(job)
      job.signal.throwIfAborted()
      this.jobView(job, 'starting-runtime', `Using the ready ${session.gpu} GPU.`)
    }
    if (!session) {
      this.checkUploadAccount(job)
      // Only the first acquisition can yield. Once a GPU is assigned, even a
      // later reclaim or a reconnect must keep this job on Colab.
      const ready = job.request.localReady
      const yieldToLocal = (): void => {
        // Let an outstanding create settle. Deleting an as-yet absent GPU can
        // otherwise report success just before Google finishes allocating it.
        if (!this.creating) this.yieldIfLocalReady(job)
      }
      if (ready?.aborted) yieldToLocal()
      ready?.addEventListener('abort', yieldToLocal, { once: true })
      let allocation: { runtime: ColabRuntime; spec: ColabRuntimeSpecKey }
      try {
        for (;;) {
          // The limit can change while Google is deciding. Retain a recovering
          // job's checkpoint and reacquire admission before asking again.
          if (this.deps.pool && this.hasUnconfirmedRelease()) {
            await this.cleanupOrphans()
            if (this.hasUnconfirmedRelease()) {
              this.jobView(job, 'reconnecting', 'GPU release is unconfirmed. Check Runtime → Manage sessions in Colab.')
              await sleep(this.clock, this.timings.leftoverRetryMs[0] ?? 60_000, job.signal)
              continue
            }
          }
          if (this.deps.pool?.allocationBlocked()) {
            this.jobView(job, 'reconnecting', 'Waiting for a Colab GPU slot before restarting from the last checkpoint.')
          }
          const unlock = await this.deps.pool?.acquire(job.signal)
          try {
            job.signal.throwIfAborted()
            allocation = await this.acquireRuntime(job)
            break
          } catch (error) {
            if (!(error instanceof AdmissionChanged)) throw error
            if (!job.gpu && !job.request.resumePending) throw new DeferredAllocation()
          } finally {
            unlock?.()
          }
        }
      } finally {
        ready?.removeEventListener('abort', yieldToLocal)
      }
      this.yieldIfLocalReady(job)
      if (job.signal.aborted) {
        // Allocation won the API race after the local lane became free.
        this.creating = null
        await this.deleteOwnRuntime(allocation.runtime.name)
        throw new CanceledError()
      }
      session = await this.openSession(job, allocation.runtime, allocation.spec)
    }
    await this.ensureKernel(job, session)
    job.gpu = session.gpu
    return session
  }

  // -------------------------------------------------------------------------------------
  // One job on a ready runtime
  // -------------------------------------------------------------------------------------

  private async uploadCached(job: JobRun, session: Session, localPath: string): Promise<string> {
    this.checkUploadAccount(job)
    if (!existsSync(localPath)) {
      throw new JobFailure(`The capture file was not found on this computer: ${localPath}`)
    }
    const stats = statSync(localPath)
    const name = basename(localPath).replace(/[^A-Za-z0-9._-]/g, '_')
    // Repeated sweeps often have the same filename, length and timestamp but different audio.
    const hash = createHash('sha256')
    if (stats.size <= 64 * 1024) {
      hash.update(readFileSync(localPath))
    } else {
      for await (const chunk of createReadStream(localPath, { signal: job.signal })) {
        hash.update(chunk)
      }
    }
    const key = hash.digest('hex')
    const directory = `${REMOTE_ROOT}/data/${key}`
    const remotePath = `${directory}/${name}`
    const existing = await this.remote(job, session, () => session.transport.stat(remotePath))
    if (existing && existing.size === stats.size) {
      return remotePath
    }
    await this.remote(job, session, () => session.transport.makeDirectories(directory))
    let lastPercent = -10
    await this.remote(job, session, () => {
      this.checkUploadAccount(job)
      return session.transport.uploadFile(localPath, remotePath, (sent, total) => {
        if (job.signal.aborted || this.active !== job || this.session !== session) return
        const percent = total > 0 ? Math.round((sent / total) * 100) : 100
        if (percent - lastPercent >= 5 || percent === 100) {
          lastPercent = percent
          this.jobView(job, 'preparing', `Uploading ${basename(localPath)} to Colab: ${percent}%`)
        }
      }, job.signal)
    })
    return remotePath
  }

  private localPath(job: JobRun, ...parts: string[]): string {
    return join(job.request.workspaceDir, ...parts)
  }

  private async prepareAndStart(job: JobRun, session: Session, restart: boolean): Promise<void> {
    const { request, handlers, paths } = job
    const transport = session.transport
    this.jobView(job, 'preparing', 'Preparing the Colab GPU for training.')
    mkdirSync(request.workspaceDir, { recursive: true })

    // Whatever an earlier job or session left running would hold up this job's cells.
    const kernelState = await this.remote(job, session, async () => transport.getKernelState(await this.kernelOf(session)))
    if (kernelState !== 'idle' && kernelState !== 'starting') {
      await this.stopKernelWork(session)
      if (this.session !== session) {
        throw new RuntimeLostError('runtime-reclaimed')
      }
      await this.ensureKernel(job, session)
    }

    const packageSpec = request.namPackageSpec ?? DEFAULT_NAM_PACKAGE_SPEC
    if (session.installedSpec !== packageSpec) {
      handlers.onLog('Installing Neural Amp Modeler on the Colab GPU...')
      this.jobView(job, 'preparing', 'Installing Neural Amp Modeler on the Colab GPU.')
      await this.runCell(job, session, installCell(packageSpec), 'Installing Neural Amp Modeler')
      session.installedSpec = packageSpec
      this.saveRuntime(session)
    }

    handlers.onLog('Uploading the capture audio to Colab...')
    const inputRemote = await this.uploadCached(job, session, request.job.inputAudioPath)
    const outputRemote = await this.uploadCached(job, session, request.job.outputAudioPath)

    const resume = restart && !job.noResume ? job.resume : null
    this.jobView(job, 'preparing', 'Setting up the training on the Colab GPU.')
    await this.remote(job, session, () => transport.makeDirectories(paths.workspace))
    await this.runCell(job, session, resetJobCell(absolute(paths.workspace), resume === null), 'Preparing the training folder')

    let jobSpec: JobSpec = request.job
    const latencyLocked = request.preset.lockedJobFields.includes('latencySamples')
    if ((request.analyzeLatencyRemotely ?? true) && jobSpec.trainingOverrides.latencyMode === 'auto' && !latencyLocked) {
      if (job.latencySamples === null) {
        handlers.onLog('Auto-aligning input/output latency with the NAM analyzer on Colab...')
        const output = await this.runCell(job, session, latencyCell(absolute(inputRemote), absolute(outputRemote)), 'The NAM latency analyzer')
        const analysis = parseLatencyOutput(output)
        handlers.onLatencyAnalysis?.(analysis)
        if (!analysis.ok || analysis.recommendedLatency === null) {
          throw new JobFailure(`Auto latency alignment failed: ${analysis.errorMessage ?? 'NAM could not calculate a recommended delay. Switch latency to Manual and enter a value.'}`)
        }
        job.latencySamples = Math.round(analysis.recommendedLatency)
      }
      jobSpec = { ...jobSpec, trainingOverrides: { ...jobSpec.trainingOverrides, latencySamples: job.latencySamples } }
    }

    const remoteJob: JobSpec = {
      ...jobSpec,
      inputAudioPath: absolute(inputRemote),
      outputAudioPath: absolute(outputRemote),
      outputRootDir: absolute(paths.outputs)
    }
    const configs = resolveJobConfigs(remoteJob, request.preset)
    let learningConfig = withGpuTrainer(configs.learningConfig)

    const localEsr = this.localPath(job, TRAINING_METRICS_FILENAME)
    let resumeCheckpoint: string | null = null
    if (resume) {
      const resumeRoot = this.localPath(job, RESUME_DIR)
      for (const relative of listFilesRecursive(resumeRoot)) {
        const remotePath = `${paths.workspace}/${relative}`
        await this.remote(job, session, () => transport.makeDirectories(dirname(remotePath)))
        await this.remote(job, session, () => transport.uploadFile(join(resumeRoot, relative), remotePath, undefined, job.signal))
      }
      resumeCheckpoint = absolute(`${paths.workspace}/${resume.relativePath}`)
      const fitKwargs = isRecord(learningConfig.trainer_fit_kwargs) ? learningConfig.trainer_fit_kwargs : {}
      learningConfig = { ...learningConfig, trainer_fit_kwargs: { ...fitKwargs, ckpt_path: resumeCheckpoint } }
      const kept = truncateEsrHistory(existsSync(localEsr) ? readFileSync(localEsr, 'utf8') : '', resume.epochs)
      writeFileSync(localEsr, kept, 'utf8')
      await this.remote(job, session, () => transport.uploadText(paths.esr, kept))
      job.esrOffset = Buffer.byteLength(kept, 'utf8')
      job.epochsCompleted = resume.epochs
      job.lastEsr = parseEsrTail(kept)?.esr ?? null
      job.usedResume = true
    } else {
      writeFileSync(localEsr, '', 'utf8')
      rmSync(this.localPath(job, RESUME_DIR), { recursive: true, force: true })
      job.mirrored.clear()
      job.resume = null
      job.esrOffset = 0
      job.epochsCompleted = 0
      job.lastEsr = null
      job.usedResume = false
    }
    job.esrTail = ''
    job.logOffset = 0
    job.readyMirrored = false
    job.convergenceText = ''
    job.pendingControls.clear()
    job.cellResult = null
    job.cellEndedAt = null
    rmSync(this.localPath(job, CONTROLS_DIR, 'ready.json'), { force: true })

    const uploads: Array<[string, string]> = [
      ['data.json', JSON.stringify(configs.dataConfig, null, 2)],
      ['model.json', JSON.stringify(configs.modelConfig, null, 2)],
      ['learning.json', JSON.stringify(learningConfig, null, 2)],
      ['stopping-policy.json', JSON.stringify(normalizeStoppingPolicyForTraining(request.job.stopping))],
      ['train-with-metrics.py', buildTrainingMetricsScript()]
    ]
    for (const [name, text] of uploads) {
      await this.remote(job, session, () => transport.uploadText(`${paths.workspace}/${name}`, text))
    }

    const args: TrainingCellArgs = {
      workspaceDir: absolute(paths.workspace),
      launcherPath: absolute(`${paths.workspace}/train-with-metrics.py`),
      dataConfigPath: absolute(`${paths.workspace}/data.json`),
      modelConfigPath: absolute(`${paths.workspace}/model.json`),
      learningConfigPath: absolute(`${paths.workspace}/learning.json`),
      outputRootDir: absolute(paths.outputs),
      noShow: true,
      noPlots: request.noPlots,
      logPath: absolute(paths.log),
      exitCodePath: absolute(paths.exitCode)
    }
    handlers.onLog(resume
      ? `Continuing NAM training on the Colab ${session.gpu} GPU from epoch ${resume.epochs}...`
      : `Starting NAM training on the Colab ${session.gpu} GPU...`)
    await this.startTrainingCell(job, session, trainingCell(args, resumeCheckpoint))
    job.cellStarted = true
    this.persistProgress(job, true)
    const info = this.runtimeInfo(session)
    if (info) {
      handlers.onStarted({ runtime: info, resumed: false })
    }
  }

  /** Sends the training cell. It resolves once the kernel has the request; the cell runs on. */
  private async startTrainingCell(job: JobRun, session: Session, code: string): Promise<void> {
    await this.remote(job, session, async () => {
      const kernelId = await this.kernelOf(session)
      this.checkUploadAccount(job)
      await new Promise<void>((resolve, reject) => {
        let sent = false
        session.transport.execute(kernelId, code, {
          onOpen: () => {
            // The socket may open after a cancellation or a sibling denial.
            this.checkUploadAccount(job)
            job.cellStarted = true
            sent = true
            resolve()
          }
        }).then((result) => {
          job.cellResult = result
          job.cellEndedAt = this.clock.now()
          resolve()
        }, (error: unknown) => {
          if (sent) {
            // Only this socket closed; the cell keeps running and is followed over HTTP.
            this.log.info('The training cell\'s own connection closed:', describeError(error))
            return
          }
          reject(error instanceof Error ? error : new Error(String(error)))
        })
      })
    })
  }

  private async readExitCode(session: Session, paths: RemoteJobPaths): Promise<number | null> {
    const bytes = await session.transport.readFrom(paths.exitCode, 0)
    if (!bytes || bytes.length === 0) {
      return null
    }
    const code = Number.parseInt(bytes.toString('utf8').trim(), 10)
    return Number.isFinite(code) ? code : null
  }

  private async syncSidecars(job: JobRun, session: Session, final: boolean): Promise<void> {
    const { paths } = job
    const transport = session.transport
    const esr = await transport.readFrom(paths.esr, job.esrOffset)
    if (esr && esr.length > 0) {
      appendFileSync(this.localPath(job, TRAINING_METRICS_FILENAME), esr)
      job.esrOffset += esr.length
      job.esrTail = (job.esrTail + esr.toString('utf8')).slice(-8192)
      const tail = parseEsrTail(job.esrTail)
      if (tail && (tail.epoch !== job.epochsCompleted || tail.esr !== job.lastEsr)) {
        job.epochsCompleted = tail.epoch
        job.lastEsr = tail.esr
        job.handlers.onEpochProgress?.(tail.epoch, tail.esr)
      }
    }
    // The queue removes the local copies when a run (re)starts, so "missing here" means "mirror again".
    const localReady = this.localPath(job, CONTROLS_DIR, 'ready.json')
    if (!job.readyMirrored || !existsSync(localReady)) {
      const ready = await transport.readFrom(`${paths.controls}/ready.json`, 0)
      job.readyMirrored = ready !== null && ready.length > 0
      if (ready && job.readyMirrored) {
        atomicWrite(localReady, ready)
      }
    }
    if (job.readyMirrored) {
      const localConvergence = this.localPath(job, CONTROLS_DIR, 'convergence.json')
      const convergence = await transport.readFrom(`${paths.controls}/convergence.json`, 0)
      const text = convergence ? convergence.toString('utf8') : ''
      if (text.length > 0 && (text !== job.convergenceText || !existsSync(localConvergence))) {
        job.convergenceText = text
        atomicWrite(localConvergence, text)
      }
    }
    if (final) {
      const evidence = await transport.readFrom(paths.evidence, 0)
      if (evidence && evidence.length > 0) {
        const localPath = this.localPath(job, 'final-report-evidence.json')
        atomicWrite(localPath, evidence)
        job.downloads.push({ remotePath: paths.evidence, localPath, bytes: evidence.length })
      }
    }
  }

  /** Passes live export/finish requests from the local workspace to the trainer and back. */
  private async forwardControls(job: JobRun, session: Session): Promise<void> {
    const transport = session.transport
    const localDir = this.localPath(job, CONTROLS_DIR)
    const requestPath = join(localDir, 'request.json')
    if (job.readyMirrored && existsSync(requestPath)) {
      const text = readFileSync(requestPath, 'utf8')
      let id: unknown = null
      try {
        const parsed: unknown = JSON.parse(text)
        id = isRecord(parsed) ? parsed.id : null
      } catch {
        return
      }
      await transport.uploadText(`${job.paths.controls}/request.json`, text)
      rmSync(requestPath, { force: true })
      if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) {
        job.pendingControls.set(id, this.clock.now() + 10 * 60_000)
      }
    }
    for (const [id, expiresAt] of [...job.pendingControls]) {
      const response = await transport.readFrom(`${job.paths.controls}/${id}.json`, 0)
      if (response && response.length > 0) {
        const remoteDir = `${job.paths.controls}/${id}`
        if (await transport.stat(remoteDir)) {
          for (const entry of await transport.listDirectory(remoteDir)) {
            if (entry.type === 'file') {
              mkdirSync(join(localDir, id), { recursive: true })
              await transport.downloadFile(entry.path, join(localDir, id, entry.name))
            }
          }
        }
        // The response last: the queue reads the model as soon as it sees the response.
        atomicWrite(join(localDir, `${id}.json`), response)
        job.pendingControls.delete(id)
      } else if (this.clock.now() > expiresAt) {
        job.pendingControls.delete(id)
      }
    }
  }

  /** Copies the trainer's checkpoints here so a reclaimed runtime does not cost the whole run. */
  private async mirrorCheckpoints(job: JobRun, session: Session): Promise<void> {
    const transport = session.transport
    const found = new Map<string, string>()
    const walk = async (directory: string, depth: number): Promise<void> => {
      for (const entry of await transport.listDirectory(directory)) {
        const path = entry.path.replace(/^\/+/, '')
        if (entry.type === 'directory') {
          if (depth < 6) await walk(path, depth + 1)
        } else if ((basename(directory) === 'checkpoints' || entry.name.endsWith('.ckpt') || entry.name === 'packed_best.json')
          && path.startsWith(`${job.paths.workspace}/`)) {
          found.set(path.slice(job.paths.workspace.length + 1), path)
        }
      }
    }
    if (!(await transport.stat(job.paths.outputs))) {
      return
    }
    await walk(job.paths.outputs, 0)
    const root = this.localPath(job, RESUME_DIR)
    let vanished = false
    for (const [relative, remotePath] of found) {
      // Checkpoint names change with every save; small JSON side files are rewritten in place.
      if (job.mirrored.has(relative) && relative.endsWith('.ckpt')) {
        continue
      }
      const target = join(root, relative)
      mkdirSync(dirname(target), { recursive: true })
      try {
        await transport.downloadFile(remotePath, `${target}.part`)
      } catch (error) {
        rmSync(`${target}.part`, { force: true })
        // The trainer replaces its last checkpoint after every epoch, so a file can be gone
        // again between the listing and the download. That is not a connection problem.
        if ((await transport.stat(remotePath)) !== null) {
          throw error
        }
        vanished = true
        continue
      }
      renameSync(`${target}.part`, target)
      job.mirrored.add(relative)
    }
    if (vanished) {
      // The copies from the previous round still form a complete resume point; the next round
      // replaces them.
      return
    }
    for (const relative of [...job.mirrored]) {
      if (!found.has(relative)) {
        rmSync(join(root, relative), { force: true })
        job.mirrored.delete(relative)
      }
    }
    let best: ResumePoint | null = null
    for (const relative of job.mirrored) {
      const epochs = completedEpochsOfCheckpoint(basename(relative))
      if (epochs !== null && (best === null || epochs > best.epochs)) {
        best = { relativePath: relative, epochs }
      }
    }
    job.resume = best
  }

  private checkSessionLimit(job: JobRun, session: Session): void {
    if (job.warnedLimit) {
      return
    }
    const tier = this.auth.getTier()
    const limit = maxSessionMs(tier)
    const remaining = session.startedAt + limit - this.clock.now()
    if (remaining > this.timings.sessionWarnMs) {
      return
    }
    job.warnedLimit = true
    const guidance = sessionLimitGuidance(tier, Math.max(1, remaining / 60_000), Math.round(limit / 3_600_000))
    job.restartGuidance = guidance
    job.handlers.onLog('This Colab session is close to its time limit. If Colab ends it, NAM-BOT continues on a new GPU from the last saved checkpoint.')
    this.setView({ guidance })
  }

  private async drainLog(job: JobRun, session: Session, decoder: StringDecoder): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      const bytes = await session.transport.readFrom(job.paths.log, job.logOffset)
      if (!bytes || bytes.length === 0) {
        break
      }
      job.logOffset += bytes.length
      job.handlers.onTerminalData(decoder.write(bytes))
    }
    const rest = decoder.end()
    if (rest.length > 0) {
      job.handlers.onTerminalData(rest)
    }
  }

  /** Follows the running trainer until it writes its exit code. */
  private async followTraining(job: JobRun, session: Session): Promise<number> {
    const { paths } = job
    const transport = session.transport
    const decoder = new StringDecoder('utf8')
    const started = this.clock.now()
    let lastExitCheck = 0
    let lastSidecar = started
    let lastCheckpoint = started
    let firstValidationPending = true
    let lastKernelCheck = started
    let idleStrikes = 0
    let failures = 0
    let announcedDrop = false
    this.jobView(job, 'training', `Training on the Colab ${session.gpu} GPU.`)
    for (;;) {
      job.signal.throwIfAborted()
      try {
        // One round of polling. A cancel does not wait for a call that is still out.
        const finished = await this.untilCanceled(job, (async (): Promise<number | null> => {
          const bytes = await transport.readFrom(paths.log, job.logOffset)
          if (bytes === null && job.logOffset > 0) {
            throw new Error('The training log is not readable on the runtime')
          }
          const gotOutput = bytes !== null && bytes.length > 0
          if (bytes && gotOutput) {
            job.logOffset += bytes.length
            job.handlers.onTerminalData(decoder.write(bytes))
          }
          let now = this.clock.now()
          if (!gotOutput || now - lastExitCheck >= this.timings.exitCheckMs) {
            lastExitCheck = now
            const exitCode = await this.readExitCode(session, paths)
            if (exitCode !== null) {
              await this.drainLog(job, session, decoder)
              return exitCode
            }
            if (job.cellEndedAt !== null && now - job.cellEndedAt >= this.timings.exitCheckMs) {
              const detail = job.cellResult?.evalue ?? job.cellResult?.ename ?? 'the trainer did not report an exit code'
              throw new JobFailure(`The training could not run on Colab: ${detail}`)
            }
          }
          await this.forwardControls(job, session)
          if (now - lastSidecar >= this.timings.sidecarPollMs) {
            lastSidecar = now
            await this.syncSidecars(job, session, false)
          }
          const mirrorEvery = job.warnedLimit ? Math.min(this.timings.checkpointMirrorMs, 2 * 60_000) : this.timings.checkpointMirrorMs
          // ESR can arrive before the trainer finishes saving the first best checkpoint.
          // Retry on the sidecar cadence until a validated checkpoint is available.
          const earlyMirror = firstValidationPending && job.epochsCompleted > 0
            && now - lastCheckpoint >= this.timings.sidecarPollMs
          if (earlyMirror || now - lastCheckpoint >= mirrorEvery) {
            lastCheckpoint = now
            try {
              await this.mirrorCheckpoints(job, session)
              firstValidationPending = ![...job.mirrored].some((path: string): boolean =>
                path.endsWith('.ckpt') && completedEpochsOfCheckpoint(basename(path)) === null)
            } catch (error) {
              // A failed copy costs nothing now: the previous copies stay, the next round tries
              // again, and a connection that is really down shows in the next read of the log.
              this.log.warn('Copying the training checkpoints from Colab failed; trying again later:', describeError(error))
            }
          }
          now = this.clock.now()
          if (now - lastKernelCheck >= this.timings.kernelCheckMs) {
            lastKernelCheck = now
            const state = await transport.getKernelState(await this.kernelOf(session))
            idleStrikes = state === null || state === 'idle' || state === 'dead' ? idleStrikes + 1 : 0
            if (idleStrikes >= 2) {
              const exitCode = await this.readExitCode(session, paths)
              if (exitCode !== null) {
                await this.drainLog(job, session, decoder)
                return exitCode
              }
              // A runtime that is gone answers like a missing kernel; ask Colab which it is.
              throw new RuntimeLostError((await this.diagnose(session, null)) === 'gone' ? this.lostReason(session) : 'kernel-lost')
            }
          }
          this.checkSessionLimit(job, session)
          if (failures > 0) {
            failures = 0
            this.setLink({ httpDown: false, offline: false })
            if (announcedDrop) {
              announcedDrop = false
              job.handlers.onLog('Reconnected to Colab; caught up on the training output.')
            }
          }
          this.persistProgress(job)
          return null
        })(), session)
        if (finished !== null) {
          return finished
        }
      } catch (error) {
        if (job.signal.aborted || isCanceled(error)) {
          throw new CanceledError()
        }
        if (error instanceof RuntimeLostError || error instanceof JobFailure) {
          throw error
        }
        failures += 1
        if (failures <= 3 || failures % 10 === 0) {
          this.log.warn(`Following the training on Colab failed (${failures} in a row):`, describeError(error))
        }
        if (failures >= 2) {
          const verdict = await this.diagnose(session, error)
          this.log.info(`Colab says about the runtime after ${failures} failed reads: ${verdict}`)
          if (verdict === 'gone') {
            throw new RuntimeLostError(this.lostReason(session))
          }
          if (verdict === 'auth') {
            throw error instanceof ColabAuthError ? error : new ColabAuthError('Google no longer accepts the saved sign-in', true)
          }
          if (verdict === 'alive' && failures >= this.timings.maxFollowFailures) {
            throw new RuntimeLostError('kernel-lost')
          }
          this.setLink({ httpDown: true, offline: verdict === 'offline' })
          if (!announcedDrop) {
            announcedDrop = true
            job.handlers.onLog(verdict === 'offline'
              ? 'This computer lost its internet connection. Training keeps running on Colab; NAM-BOT reconnects when the connection is back.'
              : 'The connection to the Colab GPU dropped. Training keeps running there; NAM-BOT is reconnecting.')
          }
        }
        await sleep(this.clock, this.backoff(failures), job.signal)
        continue
      }
      await sleep(this.clock, this.timings.logPollMs, job.signal)
    }
  }

  private async downloadTree(job: JobRun, session: Session, remoteDir: string, localDir: string, depth: number): Promise<void> {
    mkdirSync(localDir, { recursive: true })
    const entries = await this.remote(job, session, () => session.transport.listDirectory(remoteDir))
    for (const entry of entries) {
      const localPath = join(localDir, entry.name)
      if (entry.type === 'directory') {
        if (depth < 8) {
          await this.downloadTree(job, session, entry.path, localPath, depth + 1)
        }
        continue
      }
      if (entry.size !== null && entry.size > MAX_DOWNLOAD_BYTES) {
        this.log.warn('Skipped a very large file on the Colab runtime', { path: entry.path, size: entry.size })
        continue
      }
      const bytes = await this.remote(job, session, () => session.transport.downloadFile(entry.path, localPath))
      job.downloads.push({ remotePath: entry.path, localPath, bytes })
    }
  }

  private async downloadResults(job: JobRun, session: Session): Promise<void> {
    this.jobView(job, 'downloading', 'Downloading the model and training records from Colab.')
    job.handlers.onLog('Downloading the model and training records from Colab...')
    await this.remote(job, session, () => this.syncSidecars(job, session, true))
    const entries = await this.remote(job, session, () => session.transport.listDirectory(job.paths.outputs))
    const outputRoot = job.request.outputRootDir
    mkdirSync(outputRoot, { recursive: true })
    // A continued run leaves the earlier attempt's folder (checkpoints only) beside its own.
    const runFolders = entries.filter((entry) => entry.type === 'directory').sort((a, b) => a.name.localeCompare(b.name))
    const runFolder = runFolders[runFolders.length - 1]
    for (const entry of entries) {
      if (entry.type !== 'directory' && (entry.size === null || entry.size <= MAX_DOWNLOAD_BYTES)) {
        const localPath = join(outputRoot, entry.name)
        const bytes = await this.remote(job, session, () => session.transport.downloadFile(entry.path, localPath))
        job.downloads.push({ remotePath: entry.path, localPath, bytes })
      }
    }
    if (runFolder) {
      await this.downloadTree(job, session, runFolder.path, join(outputRoot, runFolder.name), 0)
    }
    // Free the runtime's disk for the next job; the uploaded audio stays cached.
    try {
      await session.transport.execute(await this.kernelOf(session), removeJobCell(absolute(job.paths.workspace)), {}, { timeoutMs: 60_000 })
    } catch (error) {
      this.log.info('Could not tidy the job folder on the Colab runtime:', describeError(error))
    }
    rmSync(this.localPath(job, RESUME_DIR), { recursive: true, force: true })
  }

  // -------------------------------------------------------------------------------------
  // Stopping work on the kernel
  // -------------------------------------------------------------------------------------

  /** Interrupts whatever runs in the kernel and waits for it to end; replaces a stuck kernel. */
  private async stopKernelWork(session: Session): Promise<void> {
    const kernelId = session.kernelId
    const generation = this.auth.getGeneration()
    const valid = (): boolean => this.auth.isSignedIn() && generation === this.auth.getGeneration() &&
      this.ownsAccount() && this.session === session
    if (!kernelId || !valid()) {
      return
    }
    const transport = session.transport
    const deadline = this.clock.now() + this.timings.cancelGraceMs
    try {
      await transport.interruptKernel(kernelId)
      for (;;) {
        if (!valid()) return
        try {
          const state = await transport.getKernelState(kernelId)
          if (state === 'idle') return
          if (state === null || state === 'dead') break
        } catch (error) {
          // An inconclusive probe must not skip the grace period or leave an
          // interrupted but still busy kernel running alongside its replacement.
          this.log.warn('Could not verify that the Colab kernel stopped:', describeError(error))
        }
        if (this.clock.now() >= deadline) {
          this.log.warn('The Colab kernel did not stop in time; replacing it')
          if (!valid()) return
          await transport.deleteKernel(kernelId)
          const state = await transport.getKernelState(kernelId)
          if (state !== null && state !== 'dead') throw new Error('Colab did not confirm kernel deletion.')
          break
        }
        await sleep(this.clock, 2_000)
      }
    } catch (error) {
      this.log.warn('Could not stop the work on the Colab runtime cleanly:', describeError(error))
      const verdict = await this.diagnose(session, error)
      if (!valid()) return
      if (verdict === 'gone') {
        this.dropSession(session)
        return
      }
      // Keep the name as an outstanding release. No new kernel may use
      // this GPU, even across a restart or a falsely acknowledged DELETE.
      session.holdAbort?.abort()
      this.session = null
      this.persisted.runtime = null
      this.persisted.job = null
      this.save()
      if (verdict === 'alive') await this.cleanupOrphans()
      this.scheduleLeftoverCheck()
      return
    }
    if (!valid()) return
    // A new kernel is created for the next job; installed packages stay on the runtime.
    session.holdAbort?.abort()
    session.kernelId = null
    if (this.session === session) {
      this.saveRuntime(session)
    }
  }

  private async cleanupCanceled(job: JobRun): Promise<void> {
    const session = this.session
    if (!session && !job.skipCleanup && this.persisted.job?.jobId === job.request.jobId && this.persisted.runtime) {
      await this.deleteOwnRuntime(this.persisted.runtime.name)
      return
    }
    if (job.skipCleanup || !session) {
      return
    }
    if (job.cellStarted || job.cellsRunning > 0 || this.persisted.job?.jobId === job.request.jobId) {
      this.setView({ phase: 'releasing', message: 'Stopping the training on Colab.' })
      await this.stopKernelWork(session)
    }
  }

  // -------------------------------------------------------------------------------------
  // The job from start to result
  // -------------------------------------------------------------------------------------

  private result(job: JobRun, outcome: ColabJobOutcome, exitCode: number | null, message: string, guidance: ColabGuidance | null): ColabJobResult {
    return {
      outcome,
      exitCode,
      message,
      guidance,
      downloadedFiles: job.downloads,
      epochsCompleted: job.epochsCompleted,
      lastEsr: job.lastEsr,
      gpu: job.gpu,
      reconnectCount: job.reconnectCount,
      restartCount: job.restartCount,
      queueWaitMs: job.queueWaitMs,
      startedAt: iso(job.startedAt),
      finishedAt: iso(this.clock.now())
    }
  }

  /** Records a restart and tells the queue. Returns false when the job has run out of restarts. */
  private noteRestart(job: JobRun, reason: ColabJobRestartReason, tier: ColabTier, detail: string): boolean {
    job.restartCount += 1
    if (job.restartCount > this.timings.maxJobRestarts) {
      return false
    }
    const resume = job.noResume ? null : job.resume
    const restart: ColabJobRestart = {
      reason,
      resumedFromCheckpoint: resume !== null,
      resumedFromEpoch: resume?.epochs ?? 0,
      restartCount: job.restartCount,
      message: resume
        ? `${detail} NAM-BOT continues the training from the checkpoint saved at epoch ${resume.epochs}.`
        : `${detail} NAM-BOT starts the training again from the beginning.`
    }
    job.restartGuidance = runtimeReclaimedGuidance(resume?.epochs ?? null, tier)
    job.cellStarted = false
    job.warnedLimit = false
    this.persisted.job = null
    this.save()
    job.handlers.onLog(restart.message)
    job.handlers.onRestarted?.(restart)
    return true
  }

  private checkUploadAccount(job: JobRun): void {
    job.signal.throwIfAborted()
    if (this.policy.blockedAt !== null) throw new AccountBlockedError()
    const account = this.auth.getState()
    if ((job.request.resumePending || job.request.uploadSignedInAt) &&
      (!job.request.uploadSignedInAt || account.status !== 'signed-in' || account.account.signedInAt !== job.request.uploadSignedInAt)) {
      if (job.request.resumePending) throw new UploadApprovalRequired()
      throw new JobFailure('Google sign-in changed. Confirm the training location again before uploading.')
    }
    if (job.request.reattachOnly && !job.verifiedReattachment) throw new QueueResumeRequired()
  }

  /** The runtime may survive without the saved training process. An idle
   * kernel is expected if training finished while NAM-BOT was closed. */
  private async verifySavedTraining(job: JobRun, session: Session): Promise<void> {
    const kernel = await this.kernelOf(session)
    const verified = await this.remote(job, session, async () => {
      // A completed run can still be collected if the kernel endpoint is down.
      if (await this.readExitCode(session, job.paths) !== null) return 'finished'
      const state = await session.transport.getKernelState(kernel)
      if (state === 'busy') return 'busy'
      if (state !== null && state !== 'idle' && state !== 'dead') {
        throw new Error('Waiting for the saved Colab kernel to report its state')
      }
      // The trainer can finish between the two requests.
      return await this.readExitCode(session, job.paths) !== null ? 'finished' : state
    }, 'reattach')
    job.signal.throwIfAborted()
    if (verified !== 'busy' && verified !== 'finished') {
      // A definitive answer ends the reauthentication hold even when
      // starting over now requires new upload permission.
      this.persisted.job = null
      this.save()
      if (verified === null || verified === 'dead') {
        session.holdAbort?.abort()
        session.kernelId = null
        this.saveRuntime(session)
      }
      throw new RuntimeLostError('kernel-lost')
    }
    job.verifiedReattachment = true
    if (this.persisted.job?.awaitingReauth) {
      delete this.persisted.job.awaitingReauth
      this.save()
    }
  }

  private async executeJob(job: JobRun): Promise<ColabJobResult> {
    const { request, handlers } = job
    let exitCode: number | null = null
    try {
      await this.startup
      job.signal.throwIfAborted()
      if (!request.resumePending && this.persisted.job?.jobId !== request.jobId) this.checkUploadAccount(job)
      if (!this.auth.isSignedIn()) {
        return this.result(job, 'failed', null, 'Sign in to Google before training on Colab.', notSignedInGuidance())
      }
      mkdirSync(request.workspaceDir, { recursive: true })
      mkdirSync(request.outputRootDir, { recursive: true })
      if (this.auth.getTier() === 'unknown') {
        await this.auth.refreshTier()
      }
      let mode: 'fresh' | 'reattach' | 'restart' = 'fresh'
      const saved = this.persisted.job
      if (saved) {
        if (!this.session && this.persisted.runtime) {
          // Whether the saved training can be re-attached is only known once Colab answers.
          await this.waitForSavedRuntime(job)
        }
        this.clearIdleTimers()
        const session = this.session
        if (saved.jobId === request.jobId && session?.kernelId) {
          mode = 'reattach'
          job.logOffset = saved.logOffset
          job.restartCount = saved.restartCount
          const localEsr = this.localPath(job, TRAINING_METRICS_FILENAME)
          mkdirSync(request.workspaceDir, { recursive: true })
          if (existsSync(localEsr) && statSync(localEsr).size === saved.esrOffset) {
            job.esrOffset = saved.esrOffset
          } else {
            writeFileSync(localEsr, '', 'utf8')
          }
          job.cellStarted = true
        } else if (session) {
          this.checkUploadAccount(job)
          // Another job's training from before a restart still occupies the kernel.
          await this.stopKernelWork(session)
          this.persisted.job = null
          this.save()
        }
      }

      for (;;) {
        if (mode !== 'reattach') this.checkUploadAccount(job)
        const previous = this.session
        const session = await this.ensureSession(job, mode !== 'reattach')
        if (mode === 'reattach' && session !== previous) {
          // The old kernel disappeared during verification. A replacement
          // passed the upload guard but has no running trainer to follow.
          mode = 'fresh'
          job.cellStarted = false
        }
        try {
          if (mode === 'reattach') {
            await this.verifySavedTraining(job, session)
            handlers.onLog('Reconnected to the training that kept running on Colab.')
            const info = this.runtimeInfo(session)
            if (info) {
              handlers.onStarted({ runtime: info, resumed: true })
            }
          } else {
            await this.prepareAndStart(job, session, mode === 'restart')
          }
          exitCode = await this.followTraining(job, session)
          if (exitCode !== 0 && job.usedResume && !job.noResume) {
            // Continuing from the checkpoint did not work on this NAM version: start over once.
            job.noResume = true
            if (!this.noteRestart(job, 'runtime-reclaimed', this.auth.getTier(), 'Continuing from the saved checkpoint did not work.')) {
              return this.result(job, 'failed', exitCode, 'Colab ended the GPU session too many times during this training.', runtimeLostForGoodGuidance(job.restartCount - 1))
            }
            mode = 'restart'
            continue
          }
          await this.downloadResults(job, session)
          break
        } catch (error) {
          if (!(error instanceof RuntimeLostError)) {
            throw error
          }
          const tier = this.auth.getTier()
          this.setLink({ httpDown: false, offline: false, wsDown: false })
          if (error.reason === 'kernel-lost') {
            await this.stopKernelWork(session)
          } else {
            this.dropSession(session)
          }
          this.checkUploadAccount(job)
          const detail = error.reason === 'session-limit'
            ? 'Colab ended the GPU session at its time limit.'
            : error.reason === 'kernel-lost'
              ? 'The training process on the Colab GPU stopped responding.'
              : 'Colab took the GPU back before training finished.'
          if (!this.noteRestart(job, error.reason, tier, detail)) {
            return this.result(job, 'failed', null, 'Colab ended the GPU session too many times during this training.', runtimeLostForGoodGuidance(job.restartCount - 1))
          }
          mode = 'restart'
        }
      }
      return this.result(job, 'completed', exitCode, exitCode === 0
        ? 'Training finished on Colab and the results were downloaded.'
        : `The trainer on Colab exited with code ${String(exitCode)}.`, null)
    } catch (error) {
      if (job.signal.aborted || isCanceled(error)) {
        await this.cleanupCanceled(job).catch((cleanupError: unknown) => {
          this.log.warn('Cleanup after canceling the Colab job failed:', describeError(cleanupError))
        })
        if (request.localReady && job.signal.reason === request.localReady && !job.cancelRequested && !job.detach && !this.disposed) {
          if (this.hasLeftovers()) {
            return this.result(job, 'failed', null, 'Could not confirm release of the Colab GPU. Check Colab before retrying.', null)
          }
          return this.result(job, 'fallback-to-local', null, 'This computer became available before Colab assigned a GPU.', null)
        }
        return this.result(job, 'canceled', exitCode, job.detach
          ? 'NAM-BOT closed while this job was training; the training keeps running on Colab.'
          : 'Training on Colab was canceled.', null)
      }
      if (this.persisted.runtime && this.persisted.job?.jobId === request.jobId &&
        (classifyColabError(error) === 'auth' || this.auth.getState().status === 'error')) {
        this.persisted.job.awaitingReauth = true
        this.save()
        this.auth.requireReauth()
        return this.result(job, 'needs-approval', null,
          'Sign in to the original Google account to reconnect. Check Runtime → Manage sessions in Colab.', reauthRequiredGuidance())
      }
      if (error instanceof DeferredAllocation) {
        return this.result(job, 'deferred', null, 'Waiting for the available Colab GPU.', null)
      }
      if (error instanceof UploadApprovalRequired) {
        return this.result(job, 'needs-approval', null, error.message, null)
      }
      if (error instanceof QueueResumeRequired) {
        return this.result(job, 'needs-resume', null, 'The previous Colab run is no longer active. Resume Queue to restart training.', null)
      }
      const canFallback = this.canFallback(job)
      if (error instanceof NoEligibleGpuError && this.canYieldToLocal(job)) {
        return this.result(job, 'fallback-to-local', null, error.message, null)
      }
      if (error instanceof GaveUpWaitingError) {
        const fallback = canFallback
        const guidance = gaveUpWaitingGuidance(error.kind, error.waitedMs / 60_000, fallback)
        handlers.onLog(fallback
          ? 'Colab did not provide a GPU within the wait limit; this job trains on this computer instead.'
          : 'Colab did not provide a GPU within the wait limit.')
        return this.result(job, fallback ? 'fallback-to-local' : 'failed', null, fallback
          ? 'Colab did not provide a GPU within the wait limit; the job trains on this computer instead.'
          : 'Colab did not provide a GPU within the wait limit.', guidance)
      }
      if (error instanceof AccountBlockedError) {
        const fallback = canFallback
        handlers.onLog(fallback
          ? 'Google has blocked this account from Colab GPUs. NAM-BOT does not try again by itself; this job trains on this computer instead.'
          : 'Google has blocked this account from Colab GPUs. NAM-BOT does not try again by itself.')
        return this.result(job, fallback ? 'fallback-to-local' : 'failed', null,
          'Google has blocked this account from Colab GPUs; NAM-BOT does not try again by itself.', accountBlockedGuidance(fallback))
      }
      if (classifyColabError(error) === 'auth') {
        return this.result(job, 'failed', exitCode, 'Google sign-in is needed again before training on Colab.', reauthRequiredGuidance())
      }
      this.log.error('Colab training job failed:', describeError(error))
      return this.result(job, 'failed', exitCode, describeError(error), error instanceof JobFailure ? error.guidance : null)
    }
  }
}
