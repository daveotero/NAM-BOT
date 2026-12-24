// Shared contract for Colab remote training. Owned by the Colab core (src/main/colab).
// Everything here is Electron-free so the renderer, preload, IPC and the queue can import it.
import type { JobSpec, JobTrainingTarget, TrainingPresetFile } from './jobs'
import { COLAB_FEATURES } from '../../shared/colab-features'
import { normalizeJobTrainingTarget } from '../../shared/training'

/** Workspace copy of the remote training tree, kept separate from published results. */
export const COLAB_RESUME_DIR = 'colab-resume'

// ---------------------------------------------------------------------------------------
// Account and sign-in
// ---------------------------------------------------------------------------------------

export type ColabTier = 'free' | 'pro' | 'pro_plus' | 'unknown'

export interface ColabAccount {
  email: string | null
  tier: ColabTier
  signedInAt: string
}

export type ColabAuthState =
  | { status: 'signed-out' }
  | { status: 'signing-in'; authUrl: string }
  | { status: 'signed-in'; account: ColabAccount }
  | { status: 'error'; message: string; needsReauth: boolean }

// ---------------------------------------------------------------------------------------
// GPUs, session status and guidance
// ---------------------------------------------------------------------------------------

export interface ColabGpuOption {
  id: string
  label: string
  computeUnitsPerHour: number | null
  eligible: boolean
}

export type ColabSessionPhase =
  | 'idle'
  | 'requesting-runtime'
  | 'waiting-for-capacity'
  | 'starting-runtime'
  | 'preparing'
  | 'training'
  | 'reconnecting'
  | 'downloading'
  | 'keeping-warm'
  | 'releasing'
  | 'error'

export type ColabGuidanceCode =
  | 'quota-exhausted'
  | 'capacity-unavailable'
  | 'runtime-reclaimed'
  | 'reconnecting'
  | 'session-limit-approaching'
  | 'reauth-required'
  | 'network-offline'
  | 'free-tier-tips'
  | 'units-unknown'
  /** Google blocked the account from Colab runtimes (DENYLISTED). NAM-BOT does not retry by itself. */
  | 'account-blocked'

export interface ColabGuidance {
  code: ColabGuidanceCode
  severity: 'info' | 'warning' | 'error'
  title: string
  body: string
}

export interface ColabRuntimeInfo {
  id: string
  gpu: string
  startedAt: string
}

export interface ColabSessionStatus {
  /** The service summary also carries each independent runtime, in stable slot order. */
  sessions?: ColabSessionStatus[]
  /** A second allocation can be considered now; used to wake a running queue. */
  parallelReady?: boolean
  dispatchReady?: boolean
  parallelRetryAt?: string
  /** A canceled creation or a runtime release still needs confirmation. */
  cleanupPending?: boolean
  /** The queued owner of a request that can still allocate, even during shutdown. */
  pendingAllocationJobId?: string
  phase: ColabSessionPhase
  jobId: string | null
  runtime: ColabRuntimeInfo | null
  /** One short human sentence for the current phase. */
  message: string
  guidance: ColabGuidance | null
  /** ISO time of the next automatic attempt while waiting. */
  nextRetryAt: string | null
  attempt: number
  reconnectCount: number
  /** ISO time the idle runtime is kept until. */
  warmUntil: string | null
  updatedAt: string
}

// ---------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------

export interface ColabSettings {
  maxSimultaneousJobs?: 1 | 2
  /** Opt-in expires when the Google sign-in changes. */
  parallelSignedInAt?: string
  /** Retain the opt-out on older signed-in profiles until explicitly restored. */
  enabled: boolean
  trainingLocation: JobTrainingTarget
  /** 'auto' or a ColabGpuOption id. */
  preferredGpu: string
  /** Keep the runtime after the queue empties; 0 = release at once. */
  keepWarmMinutes: number
  /** 0 = wait as long as it takes. */
  maxQueueWaitMinutes: number
  /** Train locally when Colab cannot provide a GPU within maxQueueWaitMinutes. */
  fallbackToLocal: boolean
  releaseOnQuit: boolean
}

export const DEFAULT_COLAB_SETTINGS: ColabSettings = {
  maxSimultaneousJobs: 1,
  enabled: false,
  trainingLocation: 'local',
  preferredGpu: 'auto',
  keepWarmMinutes: 10,
  maxQueueWaitMinutes: 0,
  fallbackToLocal: false,
  releaseOnQuit: true
}

/** Returns a complete, range-checked settings object from anything read off disk or IPC. */
export function normalizeColabSettings(value: unknown): ColabSettings {
  const source: Record<string, unknown> = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
  const minutes = (candidate: unknown, fallback: number, max: number): number =>
    typeof candidate === 'number' && Number.isFinite(candidate) ? Math.min(max, Math.max(0, Math.round(candidate))) : fallback
  const wantsTwo = COLAB_FEATURES.parallelJobs && source.maxSimultaneousJobs === 2
  return {
    maxSimultaneousJobs: wantsTwo ? 2 : 1,
    ...(wantsTwo && typeof source.parallelSignedInAt === 'string' &&
      source.parallelSignedInAt ? { parallelSignedInAt: source.parallelSignedInAt } : {}),
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_COLAB_SETTINGS.enabled,
    // The old editor default never authorized uploads for existing local work.
    trainingLocation: normalizeJobTrainingTarget(source.trainingLocation),
    preferredGpu: typeof source.preferredGpu === 'string' && source.preferredGpu.trim().length > 0
      ? source.preferredGpu
      : DEFAULT_COLAB_SETTINGS.preferredGpu,
    keepWarmMinutes: minutes(source.keepWarmMinutes, DEFAULT_COLAB_SETTINGS.keepWarmMinutes, 120),
    maxQueueWaitMinutes: minutes(source.maxQueueWaitMinutes, DEFAULT_COLAB_SETTINGS.maxQueueWaitMinutes, 24 * 60),
    fallbackToLocal: typeof source.fallbackToLocal === 'boolean' ? source.fallbackToLocal : DEFAULT_COLAB_SETTINGS.fallbackToLocal,
    releaseOnQuit: typeof source.releaseOnQuit === 'boolean' ? source.releaseOnQuit : DEFAULT_COLAB_SETTINGS.releaseOnQuit
  }
}

export function eligibleForParallelColab(auth: ColabAuthState): boolean {
  return auth.status === 'signed-in' && Boolean(auth.account.email?.trim() && auth.account.signedInAt) &&
    (auth.account.tier === 'pro' || auth.account.tier === 'pro_plus')
}

export function effectiveColabLimit(settings: ColabSettings, auth: ColabAuthState): 1 | 2 {
  return settings.enabled && settings.maxSimultaneousJobs === 2 && eligibleForParallelColab(auth) &&
    auth.status === 'signed-in' && auth.account.signedInAt === settings.parallelSignedInAt ? 2 : 1
}

// ---------------------------------------------------------------------------------------
// Running one job
// ---------------------------------------------------------------------------------------

/**
 * One training job for Colab. All paths are LOCAL paths; the service uploads what the
 * trainer needs and mirrors what it writes back into the same local places a local run
 * uses, so the queue's existing readers keep working:
 *
 * - `workspaceDir` receives `esr-history.jsonl` (appended while training),
 *   `training-controls/ready.json`, `training-controls/convergence.json`, the response
 *   and `<id>/model.nam` of every live export/finish request, and
 *   `final-report-evidence.json`. A `training-controls/request.json` that the queue writes
 *   there (requestTrainingControl) is forwarded to the remote trainer.
 * - `outputRootDir` receives the trainer's output tree (the timestamped run folder with
 *   the .nam model, checkpoints and plots), exactly as `nam-full` lays it out locally.
 *
 * The service does not write `terminal.log`; trainer output arrives through
 * `ColabJobHandlers.onTerminalData`, as it does from the local PTY.
 */
export interface ColabJobRequest {
  /** Bound at queue approval; check again after waiting for a previous session. */
  uploadSignedInAt?: string
  resumePending?: boolean
  /** During the restart pause, only follow a surviving job. */
  reattachOnly?: boolean
  /** A waiting job can gain or lose the local option without resetting its GPU wait. */
  mayUseLocalLane?: () => boolean
  jobId: string
  /** Bound to this queue attempt, including any wait for the previous job to stop. */
  cancelSignal?: AbortSignal
  /** A free local lane can claim a Both job only before its first GPU allocation. */
  localReady?: AbortSignal
  /** The frozen job. Input/output audio paths and outputRootDir are local. */
  job: JobSpec
  /** The frozen preset used to build the NAM configs. */
  preset: TrainingPresetFile
  workspaceDir: string
  /** Normally job.outputRootDir. */
  outputRootDir: string
  noPlots: boolean
  /**
   * When the job's latency mode is 'auto' and the preset does not lock the delay, the
   * service runs NAM's latency analyzer on the Colab runtime (no local NAM install is
   * needed) and reports it through `onLatencyAnalysis`. Set false when the queue already
   * resolved the delay locally and put it in `job.trainingOverrides.latencySamples`.
   * Default true.
   */
  analyzeLatencyRemotely?: boolean
  /** pip requirement for NAM on the runtime. Default 'neural-amp-modeler'. */
  namPackageSpec?: string
}

/** Mirrors NamLatencyAnalysisResult from the local backend adapter. */
export interface ColabLatencyAnalysis {
  ok: boolean
  recommendedLatency: number | null
  inputVersion: string | null
  strongInputMatch: boolean | null
  warnings: { matchesLookahead: boolean; disagreementTooHigh: boolean } | null
  delays: number[]
  errorMessage: string | null
  output: string
}

export type ColabJobRestartReason = 'runtime-reclaimed' | 'kernel-lost' | 'session-limit'

export interface ColabJobRestart {
  reason: ColabJobRestartReason
  /** True when training continues from the last checkpoint; false when it starts over. */
  resumedFromCheckpoint: boolean
  /** Last completed epoch that is kept (0 when starting over). */
  resumedFromEpoch: number
  /** How many times this job has been restarted so far (1 for the first restart). */
  restartCount: number
  message: string
}

/**
 * Callbacks for one job. All are called on the main process event loop and must not throw.
 * The order for a normal run is: onLog* -> (onLatencyAnalysis) -> onStarted ->
 * onTerminalData* / onEpochProgress* -> onLog* -> the runJob promise resolves.
 */
export interface ColabJobHandlers {
  /**
   * Raw trainer output, the same bytes the local PTY delivers (tqdm carriage returns
   * included). After a reconnect the missed part is replayed from the remote log, without
   * duplicates.
   */
  onTerminalData: (chunk: string) => void
  /** A short human sentence about what the Colab session is doing, for the job's log. */
  onLog: (message: string) => void
  /** The trainer process has started on the runtime (the PTY onStarted equivalent). */
  onStarted: (info: { runtime: ColabRuntimeInfo; resumed: boolean }) => void
  /** Latest completed epoch and its ESR (first submodel), read from esr-history.jsonl. */
  onEpochProgress?: (epoch: number, esr: number | null) => void
  /** The remote latency analyzer finished (only when analyzeLatencyRemotely applies). */
  onLatencyAnalysis?: (result: ColabLatencyAnalysis) => void
  /**
   * The job had to be started again on a new runtime. When resumedFromCheckpoint is false
   * the local esr-history.jsonl was reset and progress starts from epoch 0 again.
   */
  onRestarted?: (restart: ColabJobRestart) => void
}

/**
 * - completed: the trainer exited by itself; see exitCode (0 = success).
 * - failed: Colab or the transfer failed for good; `message` and `guidance` say why.
 * - canceled: cancelJob() was called (or the service was disposed) before the trainer finished.
 * - fallback-to-local: Colab gave no GPU within maxQueueWaitMinutes and fallbackToLocal is
 *   on. Nothing was trained; the queue should run the job locally.
 */
export type ColabJobOutcome = 'completed' | 'failed' | 'canceled' | 'fallback-to-local' | 'needs-approval' | 'needs-resume' | 'deferred'

export interface ColabDownloadedFile {
  remotePath: string
  localPath: string
  bytes: number
}

export interface ColabJobResult {
  outcome: ColabJobOutcome
  /** Exit code of the remote trainer, null when it never ran to an exit. */
  exitCode: number | null
  /** One human sentence describing the outcome. */
  message: string
  guidance: ColabGuidance | null
  /** Files written into outputRootDir and workspaceDir. */
  downloadedFiles: ColabDownloadedFile[]
  epochsCompleted: number
  lastEsr: number | null
  /** GPU the job trained on, e.g. 'T4'; null when no runtime was ever assigned. */
  gpu: string | null
  /** Websocket re-attachments during the job. */
  reconnectCount: number
  /** Times the job was started again on a new runtime. */
  restartCount: number
  /** Milliseconds spent waiting for Colab to assign a GPU. */
  queueWaitMs: number
  startedAt: string
  finishedAt: string
}

// ---------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------

export interface ColabTrainingService {
  getAuthState(): ColabAuthState
  /** Opens the browser for Google sign-in and resolves when it ends (signed-in, error, or signed-out after cancelSignIn). */
  signIn(): Promise<ColabAuthState>
  cancelSignIn(): void
  /** Releases the runtime, revokes and forgets the tokens. */
  signOut(): Promise<void>
  getStatus(): ColabSessionStatus
  /** True when the service can accept this job now, including exact reattachments. */
  canRunJob?(jobId: string): boolean
  listGpuOptions(): Promise<ColabGpuOption[]>
  /**
   * Trains one job. Never rejects for Colab-side problems: the outcome says what happened.
   * Each runtime owns at most one job. The queue checks canRunJob before claiming work.
   */
  runJob(request: ColabJobRequest, handlers: ColabJobHandlers): Promise<ColabJobResult>
  /**
   * Stops the job in whatever phase it is. The pending runJob promise resolves with
   * outcome 'canceled'. A half-created runtime is deleted; a ready runtime follows the
   * keep-warm setting so the next job can reuse it.
   */
  cancelJob(jobId: string): Promise<void>
  /**
   * The jobIds whose training was running on Colab when NAM-BOT last closed and can still
   * be re-attached: the saved runtime still exists and no job is running now. Call it right
   * after app start; it waits for the service's own startup check, never rejects, and
   * returns [] when signed out, offline or when Colab has taken the runtime back.
   * Calling runJob with such a jobId re-attaches (onStarted reports resumed: true). The
   * service keeps the remote training alive for a few minutes after start for this; a job
   * that is not run again in that time is stopped on Colab.
   */
  getResumableJobs(): Promise<string[]>
  /** An explicit ID only releases that runtime. No ID releases all on shutdown. */
  releaseRuntime(runtimeId?: string): Promise<void>
  updateSettings(settings: ColabSettings): void
  onStatus(listener: (status: ColabSessionStatus) => void): () => void
  onAuthState(listener: (state: ColabAuthState) => void): () => void
  /** Call on app quit: stops timers and sockets; deletes the runtime when releaseOnQuit. */
  dispose(): Promise<void>
}

// ---------------------------------------------------------------------------------------
// What the app wiring hands to createColabTrainingService (src/main/colab/index.ts)
// ---------------------------------------------------------------------------------------

/** OAuth "Desktop app" client. clientSecret is not confidential for installed apps (PKCE is used). */
export interface ColabOAuthClientConfig {
  clientId: string
  clientSecret: string
}

/** Token material. Store it encrypted (Electron safeStorage); never log it. */
export interface ColabStoredTokens {
  refreshToken: string
  accessToken: string
  /** Epoch milliseconds. */
  accessTokenExpiresAt: number
  scope: string
  obtainedAt: string
  /** Filled by the service after sign-in so the account shows up before the first API call. */
  account?: ColabAccount
}

export interface ColabTokenStore {
  load(): ColabStoredTokens | null
  save(tokens: ColabStoredTokens): void
  clear(): void
}

/**
 * Small JSON document the service keeps so it can find its runtime again after an app
 * restart or crash (runtime id, kernel id, the job in flight). Contains no secrets.
 * Store it as a plain file in userData.
 */
export interface ColabStateStore {
  load(): string | null
  save(serialized: string): void
  clear(): void
}

export interface ColabLogger {
  info(message: string, ...details: unknown[]): void
  warn(message: string, ...details: unknown[]): void
  error(message: string, ...details: unknown[]): void
}

export interface ColabTrainingServiceDeps {
  /** null when the build has no OAuth client configured: sign-in then reports an error state. */
  oauthClient: ColabOAuthClientConfig | null
  tokenStore: ColabTokenStore
  stateStore: ColabStateStore
  /** shell.openExternal: opens the Google sign-in page in the user's browser. */
  openExternal: (url: string) => Promise<void>
  settings: ColabSettings
  /** Defaults to electron-log/main. */
  logger?: ColabLogger
}
