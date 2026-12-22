import { type TrainingReportData, type TrainingReportFormat, type TrainingReportResult } from '../../shared/training-report'
import { buildRuntimeTrainingReport as buildTrainingReportData } from '../reports/report-data'
import { normalizeTrainingExportEvidence } from '../reports/report-evidence'
import { EventEmitter } from 'events'
import { app, shell } from 'electron'
import { basename, dirname, extname, join, resolve } from 'path'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import log from 'electron-log/main'
import { v4 as uuidv4 } from 'uuid'
import {
  analyzeNamLatency,
  compareVersions,
  detectNamVersion,
  inspectTorchRuntime,
  runNamFull,
  TorchRuntimeSummary,
  TrainingProcessController
} from '../backend/adapter'
import { buildJobConfigs } from '../config/configBuilder'
import { getTrainingPresetById } from '../persistence/presetStore'
import {
  JobCheckpointSummary,
  JobDeviceSummary,
  JobLatencyAlignmentStatus,
  JobLatencyAlignmentSummary,
  JobPackedSubmodelCheckpointSummary,
  JobRuntimeState,
  JobSpec,
  JobStatus,
  JobTerminalProgress,
  MIN_A2_NAM_VERSION,
  buildNamMetadataPatch,
  defaultJobSpec,
  isA2TrainingPreset,
  normalizeJobSpec,
  TrainingPresetFile
} from '../types/jobs'
import { AppSettings } from '../types'
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  isJsonText,
  readJsonWithBackupSync
} from '../persistence/atomicFile'
import {
  buildUpdatedNamModelMetadata,
  hasNamModelMetadataUpdates,
  type ConfirmedNamTrainingMetadata,
  type NamExportDateMetadata
} from './namModelMetadata'
import { selectOutputRunDirectory } from './runDirectoryResolver'
import { TRAINING_METRICS_FILENAME } from '../backend/training-metrics-script'
import { EsrHistoryReader, normalizeEsrHistory } from './esr-history'
import { buildBackendSettingsKey } from '../../shared/backend-settings'
import { canRouteTraining, getPlannedJobEpochLimit, getEffectiveJobLatency, needsUploadApproval, normalizeTrainingPreset, type QueueControlState, type TrainingLocationChange, type JobTrainingTarget } from '../../shared/training'
import { accountFingerprint } from '../colab/account-identity'
import { requestTrainingControl } from './training-control'
import { convergenceCompletionLabel, normalizeConvergenceStatus, normalizeStoppingPolicyForTraining } from '../../shared/convergence'
import { TrainingStatisticsStore } from '../persistence/trainingStatisticsStore'
import type { TrainingStatistics } from '../../shared/training-statistics'
import { buildModelFilename, sanitizeFilenameStem } from '../../shared/model-filename'
import { getColabService, getColabSettings, isColabSigningOut, setColabSettings } from '../persistence/colab-service-registry'
import { saveColabSettings } from '../persistence/colab-settings-store'
import { COLAB_RESUME_DIR, effectiveColabLimit } from '../types/colab'
import type {
  ColabJobHandlers,
  ColabJobRequest,
  ColabJobResult,
  ColabLatencyAnalysis,
  ColabSessionStatus,
  ColabSettings,
  ColabTrainingService
} from '../types/colab'
import {
  COLAB_FAILED_CATEGORY,
  COLAB_GPU_UNAVAILABLE_CATEGORY,
  COLAB_RELEASED_CATEGORY,
  COLAB_RESUME_CATEGORY,
  COLAB_WAITING_CATEGORY,
  applyColabStatus,
  buildColabRunFolderName,
  createColabState,
  getRuntimeTrainingTarget,
  isColabAssignedPhase,
  normalizeColabState,
  selectMirroredRunDirectory,
  toJobColabGuidance
} from './colab-jobs'

const userDataPath = app.getPath('userData')
const queuePath = join(userDataPath, 'queue.json')
const queueControlPath = join(userDataPath, 'queue-control.json')
const workspacesPath = join(userDataPath, 'workspaces')
const ACTIVE_JOB_STATUSES: JobStatus[] = ['preparing', 'running', 'stopping', 'finalizing']
const QUEUED_JOB_STATUSES: JobStatus[] = ['queued', 'validating']
const FINISHED_JOB_STATUSES: JobStatus[] = ['succeeded', 'failed', 'canceled']
const PROGRESS_BROADCAST_INTERVAL_MS = 250
// Routine progress and ESR points reach the renderer immediately but are saved at
// most this often. A restart marks an interrupted run failed, and the workspace keeps
// its own ESR log, so frequent queue rewrites would add disk work without recovery value.
const PROGRESS_PERSIST_INTERVAL_MS = 30_000
const QUEUE_SAVE_WARNING = 'NAM-BOT could not save its job list during training'
const NUMERIC_TOKEN_PATTERN = '[+-]?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?'
const BEST_CHECKPOINT_PATTERN = new RegExp(
  `^(\\d{4})_(\\d+)_(${NUMERIC_TOKEN_PATTERN})_(${NUMERIC_TOKEN_PATTERN})\\.ckpt$`,
  'i'
)
const GUI_BEST_CHECKPOINT_PATTERN = new RegExp(
  `^checkpoint_best_(\\d{4})_(\\d+)_(${NUMERIC_TOKEN_PATTERN})_(${NUMERIC_TOKEN_PATTERN})\\.ckpt$`,
  'i'
)
const LIGHTNING_BEST_CHECKPOINT_PATTERN = new RegExp(
  `^epoch=(\\d{4})_step=(\\d+)_ESR=(${NUMERIC_TOKEN_PATTERN})_MSE=(${NUMERIC_TOKEN_PATTERN})\\.ckpt$`,
  'i'
)
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const OSC_PATTERN = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u007f]/g
const LATENCY_ALIGNMENT_STATUSES: JobLatencyAlignmentStatus[] = ['manual', 'auto_pending', 'auto_applied', 'auto_skipped', 'auto_failed']
type RunJobResult = 'completed' | 'blocked'
/** How long a stop waits for Colab to confirm before the queue moves on without it. */
const COLAB_STOP_GRACE_MS = 30_000

/** One hand-off of a job to the Colab service, from asking for a GPU to the final result. */
interface ColabAttempt {
  runtime: JobRuntimeState
  reader?: EsrHistoryReader
  pollTimer?: NodeJS.Timeout
  cancel: AbortController
  localReady?: AbortController
  /** The job left the queue (unqueued or removed) while Colab was still looking for a GPU. */
  abandoned: boolean
  rerouting?: boolean
  /** Lets the lane stop waiting for the service after a force stop or an abandoned wait. */
  release: () => void
  released: Promise<void>
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function getRuntimeModelFilePath(runtime: JobRuntimeState): string | null {
  return runtime.checkpointSummary?.modelFilePath ?? null
}

function getSuccessfulCompletionMessage(runtime: JobRuntimeState): string {
  if (runtime.completionWarnings?.length) return 'Training completed with warnings. Review the run details.'
  if (runtime.convergence?.completionReason) return `${convergenceCompletionLabel(runtime.convergence)}. Best validated model saved.`
  return runtime.finishedEarly ? 'Training finished early. Best validated model saved.' : 'Training completed successfully.'
}

interface KnownNamVersion {
  settingsKey: string
  version: string | null
}

class A2DiagnosticsPendingError extends Error {
  constructor() {
    super(
      `A2 training requires neural-amp-modeler ${MIN_A2_NAM_VERSION} or newer, but NAM-BOT could not read the installed NAM version. Open Diagnostics or click Re-check All to check this environment; the job starts once the version is confirmed.`
    )
    this.name = 'A2DiagnosticsPendingError'
  }
}

interface TranscriptAccumulator {
  currentLine: string
}

export interface ParsedEpochProgress {
  epochIndex: number
  currentEpoch: number
  totalEpochs: number | null
  currentBatch: number | null
  totalBatches: number | null
}

function formatLatencyAnalysisVersion(inputVersion: string | null): string {
  return inputVersion ? ` using NAM input ${inputVersion}` : ''
}

function normalizeLatencySamples(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
}

function getManualLatencySamples(jobSpec: JobSpec): number {
  return normalizeLatencySamples(jobSpec.trainingOverrides.latencySamples) ?? 0
}

function formatLatencySamples(samples: number): string {
  return `${samples} sample${Math.abs(samples) === 1 ? '' : 's'}`
}

function createInitialLatencyAlignment(jobSpec: JobSpec, preset?: TrainingPresetFile): JobLatencyAlignmentSummary {
  if (preset?.lockedJobFields.includes('latencySamples')) {
    return {
      mode: jobSpec.trainingOverrides.latencyMode ?? 'manual',
      status: jobSpec.trainingOverrides.latencyMode === 'auto' ? 'auto_skipped' : 'manual',
      delaySamples: getEffectiveJobLatency(jobSpec, preset),
      inputVersion: null,
      message: 'Delay is controlled by the preset data config.'
    }
  }
  if (jobSpec.trainingOverrides.latencyMode === 'auto') {
    return {
      mode: 'auto',
      status: 'auto_pending',
      delaySamples: null,
      inputVersion: null,
      message: 'Waiting to run NAM latency analyzer.'
    }
  }

  const delaySamples = getManualLatencySamples(jobSpec)
  return {
    mode: 'manual',
    status: 'manual',
    delaySamples,
    inputVersion: null,
    message: `Manual delay: ${formatLatencySamples(delaySamples)}.`
  }
}

function getPresetLockedLatencySamples(preset: TrainingPresetFile): number | null {
  const dataCommon = isRecord(preset.expert.data) && isRecord(preset.expert.data.common)
    ? preset.expert.data.common
    : null
  return normalizeLatencySamples(dataCommon?.delay)
}

function cloneJobSpec(jobSpec: JobSpec): JobSpec {
  const recipe = structuredClone(jobSpec)
  delete recipe.trainingTarget
  return recipe
}

function resolveWorkspaceRoot(settings: AppSettings | null): string {
  const configuredRoot = settings?.defaultWorkspaceRoot?.trim()
  if (configuredRoot && configuredRoot.length > 0) {
    return configuredRoot
  }
  return workspacesPath
}

function buildDefaultSpecTemplate(jobId: string, jobName: string, outputRootDir: string): JobSpec {
  return {
    ...JSON.parse(JSON.stringify(defaultJobSpec)) as Omit<JobSpec, 'id' | 'createdAt' | 'updatedAt'>,
    id: jobId,
    name: jobName,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    outputRootDir
  }
}

function normalizePersistedJobSpec(value: unknown, fallbackId: string, fallbackName: string, fallbackOutputRootDir: string): JobSpec {
  if (typeof value !== 'object' || value === null) {
    return buildDefaultSpecTemplate(fallbackId, fallbackName, fallbackOutputRootDir)
  }

  const candidate = value as Record<string, unknown>
  const fallback = buildDefaultSpecTemplate(fallbackId, fallbackName, fallbackOutputRootDir)
  const normalized = normalizeJobSpec(candidate)
  return {
    ...fallback,
    ...normalized,
    ...(candidate.trainingTarget === 'colab' || candidate.trainingTarget === 'local' || candidate.trainingTarget === 'both'
      ? { trainingTarget: candidate.trainingTarget } : {}),
    id: typeof candidate.id === 'string' ? candidate.id : fallback.id,
    name: typeof candidate.name === 'string' ? candidate.name : normalized.name,
    outputRootDir: typeof candidate.outputRootDir === 'string' ? candidate.outputRootDir : fallback.outputRootDir
  }
}

function buildPublishedModelPath(runtime: JobRuntimeState, modelPath: string): string {
  return join(dirname(modelPath), buildModelFilename(runtime.frozenJob, runtime.frozenPreset?.name, runtime.checkpointSummary?.bestValidationEsr))
}

function buildUniqueSiblingPath(targetPath: string): string {
  if (!existsSync(targetPath)) {
    return targetPath
  }

  const targetDirectory = dirname(targetPath)
  const extension = extname(targetPath)
  const baseName = basename(targetPath, extension)
  for (let index = 2; index < 1000; index += 1) {
    const candidatePath = join(targetDirectory, `${baseName} - ${index}${extension}`)
    if (!existsSync(candidatePath)) {
      return candidatePath
    }
  }

  return join(targetDirectory, `${baseName} - ${Date.now()}${extension}`)
}

function readTerminalTail(terminalPath: string, lineCount: number): string {
  try {
    return existsSync(terminalPath)
      ? readFileSync(terminalPath, 'utf-8').trim().split(/\r?\n/).slice(-lineCount).join('\n')
      : ''
  } catch (error) {
    log.warn('Could not read the end of the terminal log:', error)
    return ''
  }
}

function stripTerminalControlSequences(value: string): string {
  return value.replace(OSC_PATTERN, '').replace(ANSI_PATTERN, '').replace(CONTROL_PATTERN, '')
}

function parseNumericToken(value: string): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isA2DiagnosticsPendingError(value: unknown): value is A2DiagnosticsPendingError {
  return value instanceof A2DiagnosticsPendingError
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function buildNamExportDate(date: Date): NamExportDateMetadata {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds()
  }
}

function deriveTrainedEpochs(runtime: JobRuntimeState): number | null {
  const latestCheckpointEpoch = runtime.checkpointSummary?.latestCheckpointEpoch
  if (typeof latestCheckpointEpoch === 'number' && Number.isInteger(latestCheckpointEpoch) && latestCheckpointEpoch >= 0) {
    return latestCheckpointEpoch + 1
  }

  if (isPositiveInteger(runtime.currentEpoch)) {
    return runtime.currentEpoch
  }

  if ((runtime.status === 'succeeded' || runtime.status === 'finalizing') && isPositiveInteger(runtime.plannedEpochs)) {
    return runtime.plannedEpochs
  }

  return null
}

function readConfirmedTrainingMetadata(runtime: JobRuntimeState): ConfirmedNamTrainingMetadata {
  const trainingMetadata: ConfirmedNamTrainingMetadata = {}
  const bestValidationEsr = runtime.checkpointSummary?.bestValidationEsr
  if (bestValidationEsr != null) {
    trainingMetadata.validationEsr = bestValidationEsr
  }

  const packedSubmodels = runtime.checkpointSummary?.packedSubmodels
  if (packedSubmodels && packedSubmodels.length > 0) {
    trainingMetadata.packedSubmodels = packedSubmodels.map((submodel) => ({
      submodelIndex: submodel.submodelIndex,
      submodelName: submodel.submodelName ?? null,
      validationEsr: submodel.bestValidationEsr ?? null,
      epoch: submodel.epoch ?? null,
      step: submodel.step ?? null
    }))
  }

  // Only the delay comes from the generated data config; epochs and preset do not need it.
  const dataConfigPath = runtime.generatedConfigPaths?.dataConfig
  if (dataConfigPath && existsSync(dataConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(dataConfigPath, 'utf-8')) as unknown
      const delay = isRecord(parsed) && isRecord(parsed.common) ? parsed.common.delay : undefined
      if (typeof delay === 'number' && Number.isFinite(delay)) {
        if (runtime.frozenJob.trainingOverrides.latencyMode === 'auto') {
          trainingMetadata.autoLatency = delay
        } else {
          trainingMetadata.manualLatency = delay
        }
      }
    } catch (error) {
      log.warn('Failed to read generated data config for NAM training metadata:', error)
    }
  }

  const trainedEpochs = deriveTrainedEpochs(runtime)
  if (trainedEpochs != null) {
    trainingMetadata.trainedEpochs = trainedEpochs
  }

  const presetName = runtime.frozenPreset?.name.trim()
  if (presetName) {
    trainingMetadata.presetName = presetName
  }

  return trainingMetadata
}

function buildStructuredProgressLine(progress: JobTerminalProgress): string | null {
  if (progress.currentEpoch && progress.totalEpochs && progress.currentBatch && progress.totalBatches) {
    return `Epoch ${progress.currentEpoch} of ${progress.totalEpochs} - batch ${progress.currentBatch}/${progress.totalBatches}`
  }
  if (progress.currentEpoch && progress.totalEpochs) {
    return `Epoch ${progress.currentEpoch} of ${progress.totalEpochs}`
  }
  if (progress.currentBatch && progress.totalBatches) {
    return `Batch ${progress.currentBatch}/${progress.totalBatches}`
  }
  return null
}

function computeOverallProgressPercent(progress: JobTerminalProgress): number | null {
  if (progress.currentEpoch && progress.totalEpochs && progress.currentBatch && progress.totalBatches && progress.totalBatches > 0) {
    const completedEpochs = Math.max(0, progress.currentEpoch - 1)
    const epochFraction = progress.currentBatch / progress.totalBatches
    return Number((((completedEpochs + epochFraction) / progress.totalEpochs) * 100).toFixed(1))
  }
  if (progress.currentEpoch && progress.totalEpochs && progress.totalEpochs > 0) {
    return Number(((Math.max(0, progress.currentEpoch - 1) / progress.totalEpochs) * 100).toFixed(1))
  }
  if (progress.currentBatch && progress.totalBatches && progress.totalBatches > 0) {
    return Number(((progress.currentBatch / progress.totalBatches) * 100).toFixed(1))
  }
  return null
}

export function parseEpochProgressLine(trimmed: string, plannedEpochs: number | null | undefined): ParsedEpochProgress | null {
  // Word boundaries keep 'Epoch 12/99' without a batch counter from backtracking into epoch 1, batch 2/99.
  const epochProgressMatch = /Epoch\s+(\d+)\b(?:\/(\d+)\b)?.*?(\d+)\/(\d+)(?![\d/])/i.exec(trimmed)
  if (epochProgressMatch) {
    const epochIndex = parseInt(epochProgressMatch[1], 10)
    const totalEpochIndex = epochProgressMatch[2] ? parseInt(epochProgressMatch[2], 10) : null
    return {
      epochIndex,
      currentEpoch: epochIndex + 1,
      totalEpochs: plannedEpochs ?? (totalEpochIndex != null ? totalEpochIndex + 1 : null),
      currentBatch: parseInt(epochProgressMatch[3], 10),
      totalBatches: parseInt(epochProgressMatch[4], 10)
    }
  }

  const epochOnlyMatch = /Epoch\s+(\d+)(?:\/(\d+))?/i.exec(trimmed)
  if (!epochOnlyMatch) {
    return null
  }

  const epochIndex = parseInt(epochOnlyMatch[1], 10)
  const totalEpochIndex = epochOnlyMatch[2] ? parseInt(epochOnlyMatch[2], 10) : null
  return {
    epochIndex,
    currentEpoch: epochIndex + 1,
    totalEpochs: plannedEpochs ?? (totalEpochIndex != null ? totalEpochIndex + 1 : null),
    currentBatch: null,
    totalBatches: null
  }
}

function chooseAccelerator(torchRuntime: TorchRuntimeSummary | null): string {
  if (torchRuntime?.cudaAvailable) {
    return 'gpu'
  }
  if (torchRuntime?.mpsAvailable) {
    return 'mps'
  }
  if (torchRuntime) {
    return 'cpu'
  }
  return 'auto'
}

function buildDeviceSummary(
  torchRuntime: TorchRuntimeSummary | null,
  acceleratorRequested: string
): JobDeviceSummary {
  return {
    torchVersion: torchRuntime?.torchVersion ?? null,
    acceleratorRequested,
    acceleratorUsed: null,
    cudaAvailable: torchRuntime?.cudaAvailable ?? null,
    cudaDeviceCount: torchRuntime?.cudaDeviceCount ?? null,
    deviceName: torchRuntime?.deviceName ?? null,
    startupMessage: null
  }
}

function parseCheckpointFile(
  filePath: string
): {
  epoch: number | null
  esr: number | null
  mse: number | null
} | null {
  const fileName = filePath.replace(/\\/g, '/').split('/').pop()
  if (!fileName) {
    return null
  }

  const bestMatch =
    BEST_CHECKPOINT_PATTERN.exec(fileName)
    ?? GUI_BEST_CHECKPOINT_PATTERN.exec(fileName)
    ?? LIGHTNING_BEST_CHECKPOINT_PATTERN.exec(fileName)
  if (bestMatch) {
    return {
      epoch: parseInt(bestMatch[1], 10),
      esr: parseNumericToken(bestMatch[3]),
      mse: parseNumericToken(bestMatch[4])
    }
  }

  const epochMatch = /^checkpoint_epoch_(?:epoch=)?(\d{4})\.ckpt$/i.exec(fileName)
  if (epochMatch) {
    return {
      epoch: parseInt(epochMatch[1], 10),
      esr: null,
      mse: null
    }
  }

  const lastMatch = /^checkpoint_last_(\d{4})_(\d+)\.ckpt$/i.exec(fileName)
  if (lastMatch) {
    return {
      epoch: parseInt(lastMatch[1], 10),
      esr: null,
      mse: null
    }
  }

  return null
}

interface ArtifactIdentity {
  key: string
  fingerprint: string
  modifiedAt: number
}

/** Follow directory links and retain the full file ID even on 64-bit volumes. */
function artifactIdentity(filePath: string): ArtifactIdentity {
  const stats = statSync(filePath, { bigint: true })
  const key = stats.ino ? `${stats.dev}:${stats.ino}` : realpathSync.native(filePath)
  return { key, fingerprint: `${stats.mtimeNs}:${stats.size}`, modifiedAt: Number(stats.mtimeMs) }
}

function samePhysicalPath(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true
  if (!existsSync(left) || !existsSync(right)) return false
  return artifactIdentity(left).key === artifactIdentity(right).key
}

function isTrainingArtifactPath(filePath: string): boolean {
  const normalized = filePath.toLowerCase()
  return normalized.endsWith('.nam')
    || normalized.endsWith('.ckpt')
    || normalized.endsWith('comparison.png')
    || normalized.endsWith('packed_best.json')
}

function snapshotTrainingArtifacts(outputRootDirectory: string): Map<string, string> {
  const snapshot = new Map<string, string>()
  for (const filePath of walkTrainingArtifacts(outputRootDirectory, 4)) {
    if (!isTrainingArtifactPath(filePath)) {
      continue
    }
    try {
      const { key, fingerprint } = artifactIdentity(filePath)
      snapshot.set(key, fingerprint)
    } catch (error) {
      log.warn('Failed to snapshot pre-existing training artifact:', filePath, error)
    }
  }
  return snapshot
}

function readPackedBestSubmodels(
  metadataPath: string,
  artifactBaseline?: Map<string, string>
): JobPackedSubmodelCheckpointSummary[] {
  if (!existsSync(metadataPath)) {
    return []
  }

  try {
    const { key, fingerprint } = artifactIdentity(metadataPath)
    if (artifactBaseline?.get(key) === fingerprint) {
      return []
    }

    const parsed = JSON.parse(readFileSync(metadataPath, 'utf-8')) as unknown
    if (!isRecord(parsed) || !Array.isArray(parsed.submodels)) {
      return []
    }

    return parsed.submodels.flatMap((entry): JobPackedSubmodelCheckpointSummary[] => {
      if (!isRecord(entry)) {
        return []
      }

      const submodelIndex = typeof entry.submodel_index === 'number' && Number.isInteger(entry.submodel_index)
        ? entry.submodel_index
        : null
      if (submodelIndex == null) {
        return []
      }

      return [{
        submodelIndex,
        submodelName: typeof entry.submodel_name === 'string' ? entry.submodel_name : null,
        bestValidationEsr: typeof entry.best_metric === 'number' && Number.isFinite(entry.best_metric) ? entry.best_metric : null,
        epoch: typeof entry.epoch === 'number' && Number.isFinite(entry.epoch) ? entry.epoch : null,
        step: typeof entry.step === 'number' && Number.isFinite(entry.step) ? entry.step : null,
        checkpointPath: typeof entry.checkpoint_path === 'string' ? entry.checkpoint_path : null
      }]
    })
  } catch (error) {
    log.warn('Failed to read packed A2 checkpoint metadata:', metadataPath, error)
    return []
  }
}

function getSubmodelChannelCount(submodel: JobPackedSubmodelCheckpointSummary): number | null {
  const match = /^channels_(\d+)$/i.exec(submodel.submodelName ?? '')
  if (!match) {
    return null
  }
  const channelCount = Number(match[1])
  return Number.isFinite(channelCount) ? channelCount : null
}

function selectPrimaryPackedSubmodel(
  submodels: JobPackedSubmodelCheckpointSummary[]
): JobPackedSubmodelCheckpointSummary | null {
  if (submodels.length === 0) {
    return null
  }

  const metricSubmodels = submodels.filter((submodel) => submodel.bestValidationEsr != null)
  const candidates = metricSubmodels.length > 0 ? metricSubmodels : submodels

  return [...candidates].sort((left, right) => {
    const leftChannels = getSubmodelChannelCount(left)
    const rightChannels = getSubmodelChannelCount(right)
    if (leftChannels != null && rightChannels != null && leftChannels !== rightChannels) {
      return rightChannels - leftChannels
    }
    if (leftChannels != null && rightChannels == null) {
      return -1
    }
    if (leftChannels == null && rightChannels != null) {
      return 1
    }
    return right.submodelIndex - left.submodelIndex
  })[0]
}

function walkTrainingArtifacts(rootDir: string, depth: number): string[] {
  if (!existsSync(rootDir) || depth < 0) {
    return []
  }

  const files: string[] = []
  const entries = readdirSync(rootDir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      // A local trainer may write directly into the shared root. A concurrent
      // Colab download beneath it belongs exclusively to the remote job.
      if (entry.name === 'training-controls' || /^\d{4}(?:-\d{2}){5}-colab(?: - \d+)?$/i.test(entry.name)) continue
      files.push(...walkTrainingArtifacts(fullPath, depth - 1))
      continue
    }
    files.push(fullPath)
  }
  return files
}

function buildCheckpointSummary(
  outputRunDirectory: string,
  startedAt: string | undefined,
  usesPackedA2: boolean,
  isColab: boolean,
  artifactBaseline?: Map<string, string>,
  exportedModelPaths: string[] = []
): JobCheckpointSummary | null {
  if (!existsSync(outputRunDirectory)) {
    return null
  }

  const startedAtMs = startedAt ? Date.parse(startedAt) : 0
  const files = walkTrainingArtifacts(outputRunDirectory, 4).filter((filePath) => {
    try {
      const { key, fingerprint, modifiedAt } = artifactIdentity(filePath)
      if (artifactBaseline?.get(key) === fingerprint) {
        return false
      }
      return modifiedAt >= startedAtMs - 15_000
    } catch (error) {
      log.warn('Failed to stat training artifact:', filePath, error)
      return false
    }
  })

  let checkpointCount = 0
  let latestCheckpointEpoch: number | null = null
  let bestValidationEsr: number | null = null
  let bestValidationMse: number | null = null
  let bestCheckpointPath: string | null = null
  let modelFilePath: string | null = null
  let comparisonPlotPath: string | null = null
  const mirroredMetadata = isColab ? files.find((file: string): boolean => basename(file) === 'packed_best.json') : undefined
  const packedSubmodels = readPackedBestSubmodels(mirroredMetadata ?? join(outputRunDirectory, 'packed_best.json'), artifactBaseline)
  // On Colab, packed_best.json names the runtime's absolute paths. Only point at
  // checkpoints that have actually arrived beside the local copy of the metadata.
  for (const submodel of packedSubmodels) {
    if (mirroredMetadata && submodel.checkpointPath && !files.includes(submodel.checkpointPath)) {
      const local = join(dirname(mirroredMetadata), basename(submodel.checkpointPath))
      submodel.checkpointPath = files.includes(local) ? local : null
    }
  }
  const primaryPackedSubmodel = usesPackedA2 ? selectPrimaryPackedSubmodel(packedSubmodels) : null

  for (const filePath of files) {
    const normalized = filePath.toLowerCase()
    if (normalized.endsWith('.nam') && !exportedModelPaths.some((path) => resolve(path).toLowerCase() === resolve(filePath).toLowerCase())) {
      modelFilePath = filePath
    } else if (normalized.endsWith('comparison.png')) {
      comparisonPlotPath = filePath
    }

    if (!normalized.endsWith('.ckpt')) {
      continue
    }

    checkpointCount += 1
    const parsed = parseCheckpointFile(filePath)
    if (!parsed) {
      continue
    }

    if (parsed.epoch != null) {
      latestCheckpointEpoch = latestCheckpointEpoch == null ? parsed.epoch : Math.max(latestCheckpointEpoch, parsed.epoch)
    }

    if (parsed.esr != null && (bestValidationEsr == null || parsed.esr < bestValidationEsr)) {
      bestValidationEsr = parsed.esr
      bestValidationMse = parsed.mse
      bestCheckpointPath = filePath
    }
  }

  if (checkpointCount === 0 && packedSubmodels.length === 0 && !modelFilePath && !comparisonPlotPath) {
    return null
  }

  return {
    checkpointCount,
    latestCheckpointEpoch,
    bestValidationEsr: primaryPackedSubmodel ? primaryPackedSubmodel.bestValidationEsr ?? null : bestValidationEsr,
    bestValidationMse: primaryPackedSubmodel ? null : bestValidationMse,
    packedSubmodels: packedSubmodels.length > 0 ? packedSubmodels : undefined,
    bestCheckpointPath: primaryPackedSubmodel?.checkpointPath ?? bestCheckpointPath,
    modelFilePath,
    comparisonPlotPath
  }
}

function checkpointSummariesEqual(
  left: JobCheckpointSummary | undefined,
  right: JobCheckpointSummary | undefined
): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
}

function normalizeJobStatus(value: unknown): JobStatus {
  const allowedStatuses = new Set<JobStatus>([
    'draft',
    'queued',
    'validating',
    'preparing',
    'running',
    'stopping',
    'finalizing',
    'succeeded',
    'failed',
    'canceled'
  ])

  if (typeof value === 'string' && allowedStatuses.has(value as JobStatus)) {
    return value as JobStatus
  }
  return 'queued'
}

function normalizePackedSubmodels(value: unknown): JobPackedSubmodelCheckpointSummary[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }

  const submodels = value.flatMap((entry): JobPackedSubmodelCheckpointSummary[] => {
    if (!isRecord(entry)) {
      return []
    }

    const submodelIndex = typeof entry.submodelIndex === 'number' && Number.isInteger(entry.submodelIndex)
      ? entry.submodelIndex
      : null
    if (submodelIndex == null) {
      return []
    }

    return [{
      submodelIndex,
      submodelName: typeof entry.submodelName === 'string' ? entry.submodelName : null,
      bestValidationEsr: typeof entry.bestValidationEsr === 'number' && Number.isFinite(entry.bestValidationEsr)
        ? entry.bestValidationEsr
        : typeof entry.bestValidationMetric === 'number' && Number.isFinite(entry.bestValidationMetric)
          ? entry.bestValidationMetric
          : null,
      epoch: typeof entry.epoch === 'number' && Number.isFinite(entry.epoch) ? entry.epoch : null,
      step: typeof entry.step === 'number' && Number.isFinite(entry.step) ? entry.step : null,
      checkpointPath: typeof entry.checkpointPath === 'string' ? entry.checkpointPath : null
    }]
  })

  return submodels.length > 0 ? submodels : undefined
}

function normalizeLatencyAlignment(value: unknown): JobLatencyAlignmentSummary | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  const mode = value.mode === 'auto' || value.mode === 'manual' ? value.mode : null
  const status = typeof value.status === 'string' && LATENCY_ALIGNMENT_STATUSES.includes(value.status as JobLatencyAlignmentStatus)
    ? value.status as JobLatencyAlignmentStatus
    : null

  if (!mode || !status) {
    return undefined
  }

  return {
    mode,
    status,
    delaySamples: normalizeLatencySamples(value.delaySamples),
    inputVersion: typeof value.inputVersion === 'string' ? value.inputVersion : null,
    message: typeof value.message === 'string' ? value.message : null
  }
}

function normalizeProgress(value: unknown): JobTerminalProgress | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }

  const candidate = value as Record<string, unknown>
  return {
    currentEpoch: typeof candidate.currentEpoch === 'number' ? candidate.currentEpoch : null,
    totalEpochs: typeof candidate.totalEpochs === 'number' ? candidate.totalEpochs : null,
    currentBatch: typeof candidate.currentBatch === 'number' ? candidate.currentBatch : null,
    totalBatches: typeof candidate.totalBatches === 'number' ? candidate.totalBatches : null,
    percent: typeof candidate.percent === 'number' ? candidate.percent : null,
    elapsed: typeof candidate.elapsed === 'string' ? candidate.elapsed : null,
    rate: typeof candidate.rate === 'string' ? candidate.rate : null
  }
}

function normalizeRuntimeState(value: unknown): JobRuntimeState | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }

  const candidate = value as Record<string, unknown>
  if (typeof candidate.jobId !== 'string') {
    return null
  }

  const fallbackName = typeof candidate.jobName === 'string' ? candidate.jobName : 'Recovered Job'
  const fallbackOutputRootDir = typeof candidate.outputRootDir === 'string' ? candidate.outputRootDir : ''
  return {
    jobId: candidate.jobId,
    jobName: fallbackName,
    status: normalizeJobStatus(candidate.status),
    pid: typeof candidate.pid === 'number' ? candidate.pid : null,
    queuedAt: typeof candidate.queuedAt === 'string' ? candidate.queuedAt : undefined,
    startedAt: typeof candidate.startedAt === 'string' ? candidate.startedAt : undefined,
    finishedAt: typeof candidate.finishedAt === 'string' ? candidate.finishedAt : undefined,
    plannedEpochs: typeof candidate.plannedEpochs === 'number' ? candidate.plannedEpochs : null,
    currentEpoch: typeof candidate.currentEpoch === 'number' ? candidate.currentEpoch : null,
    exitCode: typeof candidate.exitCode === 'number' ? candidate.exitCode : null,
    resolvedRunDirectory:
      typeof candidate.resolvedRunDirectory === 'string' ? candidate.resolvedRunDirectory : null,
    workspaceDirectory:
      typeof candidate.workspaceDirectory === 'string' ? candidate.workspaceDirectory : null,
    outputRootDir: fallbackOutputRootDir,
    generatedConfigPaths:
      typeof candidate.generatedConfigPaths === 'object' && candidate.generatedConfigPaths !== null
        ? {
            dataConfig:
              typeof (candidate.generatedConfigPaths as Record<string, unknown>).dataConfig === 'string'
                ? String((candidate.generatedConfigPaths as Record<string, unknown>).dataConfig)
                : '',
            modelConfig:
              typeof (candidate.generatedConfigPaths as Record<string, unknown>).modelConfig === 'string'
                ? String((candidate.generatedConfigPaths as Record<string, unknown>).modelConfig)
                : '',
            learningConfig:
              typeof (candidate.generatedConfigPaths as Record<string, unknown>).learningConfig === 'string'
                ? String((candidate.generatedConfigPaths as Record<string, unknown>).learningConfig)
                : ''
          }
        : undefined,
    terminalLogPath: typeof candidate.terminalLogPath === 'string' ? candidate.terminalLogPath : null,
    publishedTerminalLogPath:
      typeof candidate.publishedTerminalLogPath === 'string' ? candidate.publishedTerminalLogPath : null,
    publishedModelPath:
      typeof candidate.publishedModelPath === 'string' ? candidate.publishedModelPath : null,
    logSummary:
      typeof candidate.logSummary === 'object' && candidate.logSummary !== null
        ? {
            latestTerminalLine:
              typeof (candidate.logSummary as Record<string, unknown>).latestTerminalLine === 'string'
                ? String((candidate.logSummary as Record<string, unknown>).latestTerminalLine)
                : null,
            latestStructuredLine:
              typeof (candidate.logSummary as Record<string, unknown>).latestStructuredLine === 'string'
                ? String((candidate.logSummary as Record<string, unknown>).latestStructuredLine)
                : null
          }
        : undefined,
    terminalProgress: normalizeProgress(candidate.terminalProgress ?? candidate.progress),
    deviceSummary: typeof candidate.deviceSummary === 'object' && candidate.deviceSummary !== null
      ? {
          torchVersion:
            typeof (candidate.deviceSummary as Record<string, unknown>).torchVersion === 'string'
              ? String((candidate.deviceSummary as Record<string, unknown>).torchVersion)
              : null,
          acceleratorRequested:
            typeof (candidate.deviceSummary as Record<string, unknown>).acceleratorRequested === 'string'
              ? String((candidate.deviceSummary as Record<string, unknown>).acceleratorRequested)
              : null,
          acceleratorUsed:
            typeof (candidate.deviceSummary as Record<string, unknown>).acceleratorUsed === 'string'
              ? String((candidate.deviceSummary as Record<string, unknown>).acceleratorUsed)
              : null,
          cudaAvailable:
            typeof (candidate.deviceSummary as Record<string, unknown>).cudaAvailable === 'boolean'
              ? Boolean((candidate.deviceSummary as Record<string, unknown>).cudaAvailable)
              : null,
          cudaDeviceCount:
            typeof (candidate.deviceSummary as Record<string, unknown>).cudaDeviceCount === 'number'
              ? Number((candidate.deviceSummary as Record<string, unknown>).cudaDeviceCount)
              : null,
          deviceName:
            typeof (candidate.deviceSummary as Record<string, unknown>).deviceName === 'string'
              ? String((candidate.deviceSummary as Record<string, unknown>).deviceName)
              : null,
          startupMessage:
            typeof (candidate.deviceSummary as Record<string, unknown>).startupMessage === 'string'
              ? String((candidate.deviceSummary as Record<string, unknown>).startupMessage)
              : null
        }
      : undefined,
    latencyAlignment: normalizeLatencyAlignment(candidate.latencyAlignment),
    esrHistory: normalizeEsrHistory(candidate.esrHistory),
    convergence: normalizeConvergenceStatus(candidate.convergence),
    trainingControlReady: false,
    modelExportPending: false,
    finishedEarly: candidate.finishedEarly === true,
    modelExports: Array.isArray(candidate.modelExports) ? candidate.modelExports.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.exportedAt !== 'string'
        || typeof entry.epoch !== 'number' || !Number.isSafeInteger(entry.epoch) || entry.epoch < 1) return []
      return [{ path: entry.path, epoch: entry.epoch, exportedAt: entry.exportedAt, reportEvidence: normalizeTrainingExportEvidence(entry.reportEvidence) }]
    }) : [],
    finalReportEvidence: normalizeTrainingExportEvidence(candidate.finalReportEvidence),
    trainingReports: Array.isArray(candidate.trainingReports) ? candidate.trainingReports.flatMap((entry) => {
      if (!isRecord(entry) || (entry.format !== 'png' && entry.format !== 'html') || typeof entry.path !== 'string'
        || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt))) return []
      return [{ format: entry.format, path: entry.path, createdAt: entry.createdAt, modelPath: typeof entry.modelPath === 'string' ? entry.modelPath : null }]
    }) : [],
    checkpointSummary: typeof candidate.checkpointSummary === 'object' && candidate.checkpointSummary !== null
      ? {
          checkpointCount:
            typeof (candidate.checkpointSummary as Record<string, unknown>).checkpointCount === 'number'
              ? Number((candidate.checkpointSummary as Record<string, unknown>).checkpointCount)
              : 0,
          latestCheckpointEpoch:
            typeof (candidate.checkpointSummary as Record<string, unknown>).latestCheckpointEpoch === 'number'
              ? Number((candidate.checkpointSummary as Record<string, unknown>).latestCheckpointEpoch)
              : null,
          bestValidationEsr:
            typeof (candidate.checkpointSummary as Record<string, unknown>).bestValidationEsr === 'number'
              ? Number((candidate.checkpointSummary as Record<string, unknown>).bestValidationEsr)
              : null,
          bestValidationMse:
            typeof (candidate.checkpointSummary as Record<string, unknown>).bestValidationMse === 'number'
              ? Number((candidate.checkpointSummary as Record<string, unknown>).bestValidationMse)
              : null,
          packedSubmodels: normalizePackedSubmodels((candidate.checkpointSummary as Record<string, unknown>).packedSubmodels),
          bestCheckpointPath:
            typeof (candidate.checkpointSummary as Record<string, unknown>).bestCheckpointPath === 'string'
              ? String((candidate.checkpointSummary as Record<string, unknown>).bestCheckpointPath)
              : null,
          modelFilePath:
            typeof (candidate.checkpointSummary as Record<string, unknown>).modelFilePath === 'string'
              ? String((candidate.checkpointSummary as Record<string, unknown>).modelFilePath)
              : null,
          comparisonPlotPath:
            typeof (candidate.checkpointSummary as Record<string, unknown>).comparisonPlotPath === 'string'
              ? String((candidate.checkpointSummary as Record<string, unknown>).comparisonPlotPath)
              : null
        }
      : undefined,
    stopRequestedAt: typeof candidate.stopRequestedAt === 'string' ? candidate.stopRequestedAt : undefined,
    stopMode:
      candidate.stopMode === 'graceful' || candidate.stopMode === 'force'
        ? candidate.stopMode
        : null,
    userMessages: Array.isArray(candidate.userMessages)
      ? candidate.userMessages.filter((entry): entry is string => typeof entry === 'string')
      : [],
    errorCategory: typeof candidate.errorCategory === 'string' ? candidate.errorCategory : null,
    // Records saved before Colab training existed have neither field and are local runs.
    ...(candidate.trainingTarget === 'colab' || candidate.trainingTarget === 'local' || candidate.trainingTarget === 'both' ? { trainingTarget: candidate.trainingTarget } : {}),
    ...(typeof candidate.uploadSignedInAt === 'string' ? { uploadSignedInAt: candidate.uploadSignedInAt }
      : typeof candidate.bothSignedInAt === 'string' ? { uploadSignedInAt: candidate.bothSignedInAt } : {}),
    ...(candidate.localPreflight === true ? { localPreflight: true } : {}),
    ...(typeof candidate.remoteAccount === 'string' ? { remoteAccount: candidate.remoteAccount } : {}),
    ...(candidate.awaitingColabRelease === true ? { awaitingColabRelease: true } : {}),
    ...(isRecord(candidate.colab) ? { colab: normalizeColabState(candidate.colab) } : {}),
    frozenPreset: isRecord(candidate.frozenPreset) ? normalizeTrainingPreset(candidate.frozenPreset) : undefined,
    completionWarnings: Array.isArray(candidate.completionWarnings)
      ? candidate.completionWarnings.filter((entry): entry is string => typeof entry === 'string')
      : [],
    frozenJob: normalizePersistedJobSpec(candidate.frozenJob ?? candidate.jobSpecSnapshot, candidate.jobId, fallbackName, fallbackOutputRootDir)
  }
}

export class QueueManager extends EventEmitter {
  private readonly statistics = new TrainingStatisticsStore(join(userDataPath, 'training-statistics.json'))
  private queue: JobRuntimeState[] = []
  private currentJob: JobRuntimeState | null = null
  private settings: AppSettings | null = null
  private isRunning: boolean = false
  private activeController: TrainingProcessController | null = null
  private activePreparationAbortController: AbortController | null = null
  private artifactBaselines: Map<string, Map<string, string>> = new Map()
  private outputPollTimer: NodeJS.Timeout | null = null
  private esrHistoryReader: EsrHistoryReader | null = null
  private progressBroadcastTimers: Map<string, NodeJS.Timeout> = new Map()
  private progressPersistenceTimer: NodeJS.Timeout | null = null
  private knownNamVersion: KnownNamVersion | null = null
  private bothProbe: Promise<void> | null = null
  private controlState: QueueControlState = { pauseReason: null }
  private unconfirmedController: TrainingProcessController | null = null
  private shuttingDown = false
  private readonly terminalLogWriteWarned = new Set<string>()
  // Identity matters: a removed queue item can be added again with the same job ID.
  private readonly colabAttempts = new Map<JobRuntimeState, ColabAttempt>()
  private readonly colabWorkers = new Set<Promise<void>>()
  private dispatchEnabled = false
  private stopLocationWatch: (() => void) | null = null
  private redirectLocal = false
  /** Local-lane runs started for jobs that fell back from Colab; startQueue waits for them too. */
  private localLaneKicks: Promise<void>[] = []
  /** Interrupted runs the Colab service says are still alive; they reconnect even while the queue is paused. */
  private readonly colabReattachIds = new Set<string>()
  private stopColabReattachWatch: (() => void) | null = null

  private async saveAutomaticReports(runtime: JobRuntimeState, modelPaths: string[], snapshot?: TrainingReportData): Promise<void> {
    const formats: TrainingReportFormat[] = []
    if (runtime.frozenJob.saveTrainingImage) formats.push('png')
    if (runtime.frozenJob.saveTrainingHtml) formats.push('html')
    for (const modelPath of [...new Set(modelPaths)]) {
      const data = snapshot ? { ...snapshot, modelFilename: basename(modelPath) }
        : buildTrainingReportData(runtime, { appVersion: app.getVersion(), modelPath })
      for (const format of formats) {
        try {
          const { writeTrainingReport } = await import('../reports/training-report')
          const destination = `${modelPath.replace(/\.nam$/i, '')}.training.${format}`
          const path = await writeTrainingReport(data, format, destination)
          runtime.trainingReports = [...(runtime.trainingReports ?? []), { format, path, modelPath, createdAt: data.generatedAt }]
        } catch (error) {
          this.appendCompletionWarning(runtime, `Model saved, but the ${format.toUpperCase()} training report failed: ${String(error)}. Use Save Report to retry.`)
        }
      }
    }
  }

  async saveReport(jobId: string, format: TrainingReportFormat, destination: string): Promise<TrainingReportResult> {
    const runtime = this.queue.find(entry => entry.jobId === jobId)
    if (!runtime || !FINISHED_JOB_STATUSES.includes(runtime.status)) throw new Error('Reports can be saved from finished runs.')
    const finalPath = runtime.status === 'succeeded'
      ? [runtime.publishedModelPath, runtime.checkpointSummary?.modelFilePath].find((path): path is string => typeof path === 'string' && existsSync(path))
      : null
    const snapshot = !finalPath || !existsSync(finalPath) ? runtime.modelExports?.filter(entry => existsSync(entry.path)).at(-1) : undefined
    const modelPath = finalPath && existsSync(finalPath) ? finalPath : snapshot?.path ?? null
    const data = buildTrainingReportData(runtime, { appVersion: app.getVersion(), modelPath, evidence: runtime.finalReportEvidence,
      ...(snapshot ? { evidence: snapshot.reportEvidence, snapshot: true, now: snapshot.exportedAt } : {}) })
    const { writeTrainingReport } = await import('../reports/training-report')
    const path = await writeTrainingReport(data, format, destination, true)
    runtime.trainingReports = [...(runtime.trainingReports ?? []), { format, path, modelPath, createdAt: data.generatedAt }]
    this.emitJobUpdate(runtime)
    return { paths: [path], warnings: [] }
  }

  private appendCompletionWarning(runtime: JobRuntimeState, message: string): void {
    runtime.completionWarnings = [...(runtime.completionWarnings ?? []), message]
    this.appendUserMessage(runtime, message)
    try {
      this.appendTerminalAnnotation(runtime, message)
    } catch (error) {
      log.warn('Could not write completion warning to the terminal log:', error)
    }
  }

  private appendTerminalAnnotation(runtime: JobRuntimeState, message: string): void {
    if (!runtime.terminalLogPath) {
      return
    }

    const annotation = `[NAM-BOT] ${message.replace(/\r?\n/g, '\n[NAM-BOT] ')}\n`
    appendFileSync(runtime.terminalLogPath, annotation, 'utf-8')
    if (runtime.publishedTerminalLogPath) {
      appendFileSync(runtime.publishedTerminalLogPath, annotation, 'utf-8')
    }
  }

  private appendUserMessage(runtime: JobRuntimeState, message: string, options?: { persistToTerminalLog?: boolean }): void {
    if (runtime.userMessages[runtime.userMessages.length - 1] === message) {
      return
    }
    runtime.userMessages.push(message)
    if (runtime.userMessages.length > 250) {
      runtime.userMessages = runtime.userMessages.slice(-250)
    }
    if (options?.persistToTerminalLog) {
      this.appendTerminalAnnotation(runtime, message)
    }
  }

  private ensurePublishedTerminalLog(runtime: JobRuntimeState): boolean {
    if (!runtime.resolvedRunDirectory || !runtime.terminalLogPath) {
      return false
    }

    const targetPath = join(runtime.resolvedRunDirectory, `${sanitizeFilenameStem(runtime.jobName, runtime.jobId)}.log`)
    if (runtime.publishedTerminalLogPath === targetPath && existsSync(targetPath)) {
      return false
    }

    copyFileSync(runtime.terminalLogPath, targetPath)
    runtime.publishedTerminalLogPath = targetPath
    return true
  }

  private syncPublishedTerminalLog(runtime: JobRuntimeState): void {
    if (!runtime.terminalLogPath || !runtime.publishedTerminalLogPath) {
      return
    }

    try {
      copyFileSync(runtime.terminalLogPath, runtime.publishedTerminalLogPath)
    } catch (error) {
      log.warn('Failed to synchronize published terminal log:', error)
    }
  }

  private processTerminalChunk(
    runtime: JobRuntimeState,
    accumulator: TranscriptAccumulator,
    chunk: string,
    flush: boolean
  ): string[] {
    const cleaned = stripTerminalControlSequences(chunk)
    let persistedText = ''
    const lines: string[] = []

    const pushCurrentLine = (): void => {
      const nextLine = accumulator.currentLine.replace(/\s+$/g, '')
      accumulator.currentLine = ''
      if (!nextLine) {
        return
      }
      persistedText += `${nextLine}\n`
      lines.push(nextLine)
    }

    for (const character of cleaned) {
      if (character === '\r' || character === '\n') {
        pushCurrentLine()
        continue
      }
      accumulator.currentLine += character
    }

    if (flush) {
      pushCurrentLine()
    }

    if (persistedText && runtime.terminalLogPath) {
      // Runs inside trainer output callbacks: a failed log write must not stop progress parsing.
      try {
        appendFileSync(runtime.terminalLogPath, persistedText, 'utf-8')
        if (runtime.publishedTerminalLogPath) {
          appendFileSync(runtime.publishedTerminalLogPath, persistedText, 'utf-8')
        }
      } catch (error) {
        if (!this.terminalLogWriteWarned.has(runtime.jobId)) {
          this.terminalLogWriteWarned.add(runtime.jobId)
          log.error('Could not append training output to the terminal log:', error)
        }
      }
    }

    return lines
  }

  private renameExportedModel(runtime: JobRuntimeState): void {
    const modelPath = runtime.checkpointSummary?.modelFilePath
    if (!modelPath || !existsSync(modelPath)) {
      return
    }

    if (basename(modelPath).toLowerCase() !== 'model.nam') {
      runtime.publishedModelPath = modelPath
      return
    }

    const nextPath = buildPublishedModelPath(runtime, modelPath)
    if (nextPath === modelPath) {
      runtime.publishedModelPath = modelPath
      return
    }
    if (existsSync(nextPath)) {
      runtime.publishedModelPath = modelPath
      this.appendCompletionWarning(
        runtime,
        `Training completed, but the final model could not be renamed because ${basename(nextPath)} already exists.`
      )
      return
    }

    try {
      renameSync(modelPath, nextPath)
      runtime.publishedModelPath = nextPath
      if (runtime.checkpointSummary) {
        runtime.checkpointSummary.modelFilePath = nextPath
      }
    } catch (error) {
      runtime.publishedModelPath = modelPath
      this.appendCompletionWarning(runtime, `Training completed, but renaming the final model failed: ${String(error)}`)
    }
  }

  private injectMetadataIntoExportedModel(runtime: JobRuntimeState): void {
    const modelPath = runtime.publishedModelPath ?? runtime.checkpointSummary?.modelFilePath
    if (!modelPath || !existsSync(modelPath)) {
      return
    }

    const metadataPatch = buildNamMetadataPatch(runtime.frozenJob.metadata)
    const confirmedTrainingMetadata = readConfirmedTrainingMetadata(runtime)
    const exportDate = buildNamExportDate(new Date())
    if (!hasNamModelMetadataUpdates(metadataPatch, confirmedTrainingMetadata)) {
      return
    }

    try {
      const parsed = JSON.parse(readFileSync(modelPath, 'utf-8')) as Record<string, unknown>
      const currentMetadata = typeof parsed.metadata === 'object' && parsed.metadata !== null
        ? parsed.metadata as Record<string, unknown>
        : {}

      parsed.metadata = buildUpdatedNamModelMetadata({
        currentMetadata,
        metadataPatch,
        confirmedTrainingMetadata,
        exportDate
      })
      atomicWriteFileSync(modelPath, JSON.stringify(parsed), { backup: false })
    } catch (error) {
      this.appendCompletionWarning(runtime, `Training completed, but writing NAM metadata failed: ${String(error)}`)
    }
  }

  private copyPublishedModelToOutputAudioFolder(runtime: JobRuntimeState): void {
    if (!runtime.frozenJob.copyFinalModelToOutputAudioFolder) {
      return
    }

    const sourcePath = runtime.publishedModelPath ?? runtime.checkpointSummary?.modelFilePath
    if (!sourcePath || !existsSync(sourcePath)) {
      this.appendCompletionWarning(runtime, 'Training completed, but there was no final model file to copy beside the output audio.')
      return
    }

    const outputAudioDirectory = dirname(runtime.frozenJob.outputAudioPath)
    if (!outputAudioDirectory || outputAudioDirectory === '.') {
      this.appendCompletionWarning(runtime, 'Training completed, but the output audio folder could not be resolved for the final model copy.')
      return
    }

    const targetPath = join(outputAudioDirectory, basename(sourcePath))
    try {
      if (samePhysicalPath(sourcePath, targetPath)) {
        runtime.publishedModelPath = sourcePath
        return
      }
      const local = this.currentJob
      const sharesLocalRoot = local && local !== runtime && local.outputRootDir &&
        samePhysicalPath(outputAudioDirectory, local.outputRootDir)
      const conflicts = sharesLocalRoot && (basename(targetPath).toLowerCase() === 'model.nam' ||
        buildPublishedModelPath(local, targetPath).toLowerCase() === targetPath.toLowerCase())
      const destinationPath = buildUniqueSiblingPath(conflicts ? targetPath.replace(/\.nam$/i, ' - Colab.nam') : targetPath)
      copyFileSync(sourcePath, destinationPath)
      if (local && local !== runtime) {
        const { key, fingerprint } = artifactIdentity(destinationPath)
        this.artifactBaselines.get(local.jobId)?.set(key, fingerprint)
      }
      runtime.publishedModelPath = destinationPath
      this.appendUserMessage(runtime, `Final model copied to output audio folder: ${destinationPath}`)
    } catch (error) {
      this.appendCompletionWarning(runtime, `Training completed, but copying the final model to the output audio folder failed: ${String(error)}`)
    }
  }

  constructor() {
    super()
    this.ensureDirectories()
    this.loadQueue()
    this.recoverInterruptedQueue()
    this.recordTrainingStatistics()
    try {
      if (existsSync(queueControlPath) || existsSync(`${queueControlPath}.bak`)) {
        const stored = readJsonWithBackupSync(queueControlPath)
        if (isRecord(stored) && stored.pauseReason === 'termination_unconfirmed') {
          this.controlState.pauseReason = 'termination_unconfirmed'
        }
      } else if (this.queue.some((runtime) => runtime.errorCategory === 'force_stop_failed')) {
        this.controlState.pauseReason = 'termination_unconfirmed'
      }
    } catch (error) {
      log.error('Could not read queue recovery state:', error)
      this.controlState.pauseReason = 'termination_unconfirmed'
    }
    if (!this.controlState.pauseReason && this.queue.some((runtime) => QUEUED_JOB_STATUSES.includes(runtime.status))) {
      this.controlState.pauseReason = 'restart'
    }
  }

  private ensureDirectories(): void {
    if (!existsSync(workspacesPath)) {
      mkdirSync(workspacesPath, { recursive: true })
    }
  }

  private loadQueue(): void {
    try {
      if (!existsSync(queuePath) && !existsSync(`${queuePath}.bak`)) {
        return
      }
      const parsed = readJsonWithBackupSync(queuePath)
      if (!Array.isArray(parsed)) {
        this.queue = []
        return
      }
      this.queue = parsed
        .map((runtime) => normalizeRuntimeState(runtime))
        .filter((runtime): runtime is JobRuntimeState => runtime !== null)
      log.info('Queue loaded:', this.queue.length, 'jobs')
    } catch (error) {
      log.error('Failed to load queue:', error)
      this.queue = []
    }
  }

  private recoverInterruptedQueue(): void {
    let changed = false
    const summary = getColabService()?.getStatus()
    const allocationOwners = new Set((summary?.sessions ?? [summary]).map(slot => slot?.pendingAllocationJobId))
    for (const runtime of this.queue) {
      if (allocationOwners.has(runtime.jobId) && canRouteTraining(runtime)) {
        runtime.awaitingColabRelease = true
        changed = true
      }
      if (runtime.localPreflight && canRouteTraining(runtime)) {
        delete runtime.localPreflight
        runtime.startedAt = undefined
        runtime.status = 'queued'
        runtime.terminalLogPath = null
        runtime.workspaceDirectory = null
        changed = true
      }
      if (runtime.status === 'validating') {
        runtime.status = 'queued'
        changed = true
      }
      if (!runtime.frozenPreset && QUEUED_JOB_STATUSES.includes(runtime.status)) {
        try {
          runtime.frozenPreset = structuredClone(getTrainingPresetById(runtime.frozenJob.presetId))
          runtime.plannedEpochs = getPlannedJobEpochLimit(runtime.frozenJob, runtime.frozenPreset)
        } catch (error) {
          runtime.status = 'failed'
          runtime.finishedAt = new Date().toISOString()
          runtime.errorCategory = 'missing_preset'
          this.appendUserMessage(runtime, String(error))
        }
        changed = true
      }
      if ((runtime.status === 'queued' || ACTIVE_JOB_STATUSES.includes(runtime.status)) &&
        (runtime.colab?.resumePending || runtime.errorCategory === COLAB_RESUME_CATEGORY ||
          (!runtime.colab?.fallback && (runtime.colab?.gpu || runtime.colab?.restartCount ||
            (runtime.colab?.phase && isColabAssignedPhase(runtime.colab.phase)))))) runtime.trainingTarget = 'colab'
      if (getRuntimeTrainingTarget(runtime) === 'colab' && this.recoverInterruptedColabJob(runtime)) {
        changed = true
      }
      if (canRouteTraining(runtime)) {
        if (runtime.colab?.fallback) {
          runtime.trainingTarget = 'local'
          delete runtime.uploadSignedInAt
          delete runtime.remoteAccount
          changed = true
          continue
        }
        const target = getColabSettings().trainingLocation
        if (target === 'local') delete runtime.uploadSignedInAt
        if (runtime.trainingTarget !== target || runtime.colab?.waitingForGpu) {
          this.routeWaitingJob(runtime, target)
          changed = true
        }
        continue
      }
      if (ACTIVE_JOB_STATUSES.includes(runtime.status)) {
        runtime.status = 'failed'
        runtime.finishedAt = new Date().toISOString()
        runtime.errorCategory = 'process_state_lost'
        this.appendUserMessage(
          runtime,
          'NAM-BOT restarted before this run finished, so its previous training process is no longer attached.'
        )
        changed = true
      }
    }
    if (changed) {
      this.saveQueue()
    }
  }

  /**
   * A Colab job that was in flight when NAM-BOT closed is not lost with the app: its trainer
   * runs on Colab. It goes back to the queue, and the next attempt asks the Colab service to
   * reconnect to it. Returns true when the record changed.
   */
  private recoverInterruptedColabJob(runtime: JobRuntimeState): boolean {
    if (runtime.status === 'queued') {
      const assigned = runtime.startedAt || runtime.colab?.gpu || runtime.colab?.restartCount || runtime.currentEpoch
        || (runtime.colab?.phase && isColabAssignedPhase(runtime.colab.phase))
      const resumePending = runtime.colab?.resumePending === true || runtime.errorCategory === COLAB_RESUME_CATEGORY || Boolean(assigned)
      // A clean quit can clear the wait flags, and a crash can precede setting
      // them. A lane claim alone is not a GPU assignment.
      if (!resumePending) {
        if (this.colabAttempts.has(runtime)) this.discardUnusedColabWorkspace(runtime)
        const status = getColabService()?.getStatus()
        if (status?.cleanupPending || status?.pendingAllocationJobId === runtime.jobId) runtime.awaitingColabRelease = true
        this.routeWaitingJob(runtime, getColabSettings().trainingLocation)
        return true
      }
      if (runtime.errorCategory !== COLAB_WAITING_CATEGORY && !runtime.colab?.waitingForGpu
        && !(resumePending && !runtime.colab?.resumePending)) return false
      runtime.errorCategory = resumePending ? COLAB_RESUME_CATEGORY : null
      runtime.colab = { ...createColabState(runtime.colab), ...(resumePending ? { resumePending } : {}) }
      runtime.logSummary = {
        latestTerminalLine: null,
        latestStructuredLine: resumePending ? 'Waiting to reconnect to Colab' : 'Waiting in queue for Colab'
      }
      return true
    }
    if (runtime.status === 'preparing' || runtime.status === 'running') {
      runtime.status = 'queued'
      runtime.pid = null
      runtime.errorCategory = COLAB_RESUME_CATEGORY
      runtime.colab = { ...createColabState(runtime.colab), resumePending: true }
      runtime.trainingControlReady = false
      runtime.logSummary = { ...runtime.logSummary, latestStructuredLine: 'Waiting to reconnect to Colab' }
      this.appendUserMessage(
        runtime,
        'NAM-BOT closed while this job was training on Colab. When the queue resumes, NAM-BOT reconnects to the run; if Colab has released the runtime in the meantime, training starts over.'
      )
      return true
    }
    if (runtime.status === 'stopping') {
      runtime.status = 'canceled'
      runtime.finishedAt = new Date().toISOString()
      runtime.errorCategory = 'stopped_by_user'
      this.appendUserMessage(runtime, 'NAM-BOT closed while this Colab run was being stopped, as requested.')
      void getColabService()?.cancelJob(runtime.jobId).catch((error: unknown) => log.warn('Could not cancel the interrupted Colab job:', error))
      return true
    }
    if (runtime.status === 'finalizing') {
      runtime.status = 'failed'
      runtime.finishedAt = new Date().toISOString()
      runtime.errorCategory = 'process_state_lost'
      this.appendUserMessage(
        runtime,
        'NAM-BOT closed while it was finalizing this Colab run. Training had finished; check the output folder for the downloaded model, or use Create Draft to train again.'
      )
      return true
    }
    return false
  }

  /** Compact JSON: the queue can carry long ESR histories. Routine saves skip the .bak copy. */
  private saveQueue(options: { backup?: boolean; entries?: JobRuntimeState[] } = {}): void {
    atomicWriteFileSync(queuePath, JSON.stringify(options.entries ?? this.queue), { backup: options.backup ?? true, isValidBackup: isJsonText })
    this.recordTrainingStatistics()
  }

  private recordTrainingStatistics(): void {
    try {
      this.statistics.record(this.queue)
    } catch (error) {
      // Keep training and its durable queue working if the statistics file is unavailable.
      log.error('Could not save training statistics:', error)
    }
  }

  getTrainingStatistics(): TrainingStatistics {
    this.statistics.record(this.queue)
    return this.statistics.get()
  }

  dismissRecentRun(jobId: string): TrainingStatistics {
    this.statistics.record(this.queue)
    return this.statistics.dismissRecentRun(jobId)
  }

  dismissAllRecentRuns(): TrainingStatistics {
    this.statistics.record(this.queue)
    return this.statistics.dismissAllRecentRuns()
  }

  private stopOutputPolling(): void {
    if (this.outputPollTimer) {
      clearInterval(this.outputPollTimer)
      this.outputPollTimer = null
    }
  }

  private refreshTrainingArtifacts(runtime: JobRuntimeState): boolean {
    if (!runtime.outputRootDir || !runtime.startedAt) {
      return false
    }

    let changed = this.refreshEsrHistory(runtime)
    if (runtime.workspaceDirectory) {
      const convergencePath = join(runtime.workspaceDirectory, 'training-controls', 'convergence.json')
      if (existsSync(convergencePath)) {
        try {
          const status = normalizeConvergenceStatus(JSON.parse(readFileSync(convergencePath, 'utf8')))
          if (status && JSON.stringify(status) !== JSON.stringify(runtime.convergence)) {
            runtime.convergence = status
            runtime.currentEpoch = Math.max(runtime.currentEpoch ?? 0, status.epoch)
            runtime.plannedEpochs = status.policy.mode === 'fixed' ? status.originalEpochLimit : status.policy.maxEpochs
            if (runtime.terminalProgress) {
              runtime.terminalProgress.totalEpochs = runtime.plannedEpochs
              if (runtime.plannedEpochs == null) runtime.terminalProgress.percent = null
            }
            if (status.completionReason === 'convergence') runtime.finishedEarly = true
            changed = true
          }
        } catch (error) { log.warn('Could not read convergence status:', error) }
      }
    }
    if (!runtime.trainingControlReady && runtime.workspaceDirectory
      && existsSync(join(runtime.workspaceDirectory, 'training-controls', 'ready.json'))) {
      runtime.trainingControlReady = true
      changed = true
    }
    const previousRunDirectory = runtime.resolvedRunDirectory
    // A Colab run has its own folder, so its trainer folder is found without comparing clocks.
    const isColab = getRuntimeTrainingTarget(runtime) === 'colab'
    const runDirectorySelection = isColab
      ? selectMirroredRunDirectory(runtime.outputRootDir)
      : selectOutputRunDirectory(
        runtime.outputRootDir,
        runtime.startedAt,
        previousRunDirectory
      )
    const detectedRunDirectory = runDirectorySelection.detectedRunDirectory

    if (detectedRunDirectory && detectedRunDirectory !== previousRunDirectory) {
      runtime.resolvedRunDirectory = detectedRunDirectory
      if (previousRunDirectory) {
        log.info('Rebound output run directory for active job:', {
          jobId: runtime.jobId,
          from: previousRunDirectory,
          to: detectedRunDirectory,
          kind: runDirectorySelection.kind,
          reason: runDirectorySelection.reason
        })
        this.appendUserMessage(runtime, `Training folder updated: ${detectedRunDirectory}`)
      } else {
        log.info('Resolved output run directory for active job:', {
          jobId: runtime.jobId,
          to: detectedRunDirectory,
          kind: runDirectorySelection.kind,
          reason: runDirectorySelection.reason
        })
        this.appendUserMessage(runtime, `Training folder is ready: ${detectedRunDirectory}`)
      }
      changed = true
    }

    if (runtime.resolvedRunDirectory && this.ensurePublishedTerminalLog(runtime)) {
      changed = true
    }

    // During training only the workspace has checkpoints. Never publish logs or final
    // models there: Colab removes this temporary tree after downloading the results.
    const mirrored = isColab && runtime.status === 'running'
      && !runtime.resolvedRunDirectory && runtime.workspaceDirectory
      ? selectMirroredRunDirectory(join(runtime.workspaceDirectory, COLAB_RESUME_DIR, 'outputs')).detectedRunDirectory
      : null
    const artifactDirectory = runtime.resolvedRunDirectory ?? mirrored
    const previousSummary = runtime.checkpointSummary
    const preset = runtime.frozenPreset
    const nextSummary = artifactDirectory
      ? buildCheckpointSummary(
        artifactDirectory,
        runtime.startedAt,
        preset ? isA2TrainingPreset(preset) : false,
        isColab,
        this.artifactBaselines.get(runtime.jobId),
        runtime.modelExports?.map((entry) => entry.path)
      ) ?? undefined
      : undefined

    if (!checkpointSummariesEqual(previousSummary, nextSummary)) {
      runtime.checkpointSummary = nextSummary
      if (nextSummary?.latestCheckpointEpoch != null) {
        const completedEpochs = Math.max(mirrored ? runtime.currentEpoch ?? 0 : 0, nextSummary.latestCheckpointEpoch + 1)
        runtime.currentEpoch = runtime.plannedEpochs == null
          ? completedEpochs
          : Math.min(runtime.plannedEpochs, completedEpochs)
      }

      const previousCheckpointCount = previousSummary?.checkpointCount ?? 0
      const nextCheckpointCount = nextSummary?.checkpointCount ?? 0
      if (nextCheckpointCount > previousCheckpointCount) {
        const bestEsr = nextSummary?.bestValidationEsr
        if (bestEsr != null) {
          this.appendUserMessage(
            runtime,
            `Checkpoint ${nextCheckpointCount} saved. Best validation ESR so far: ${bestEsr.toFixed(4)}.`
          )
        } else {
          this.appendUserMessage(runtime, `Checkpoint ${nextCheckpointCount} saved.`)
        }
      }

      if (!previousSummary?.modelFilePath && nextSummary?.modelFilePath) {
        this.appendUserMessage(runtime, 'A model file has been exported to the training folder.')
      }

      changed = true
    }

    return changed
  }

  private refreshEsrHistory(runtime: JobRuntimeState): boolean {
    try {
      const reader = this.colabAttempts.has(runtime) ? this.colabAttempts.get(runtime)?.reader : this.esrHistoryReader
      const records = reader?.read() ?? []
      if (records.length === 0) return false
      runtime.esrHistory = normalizeEsrHistory([...(runtime.esrHistory ?? []), ...records])
      return true
    } catch (error) {
      log.warn('Failed to read ESR history:', error)
      return false
    }
  }

  private startOutputPolling(runtime: JobRuntimeState): void {
    this.stopOutputPolling()

    const poll = () => {
      if (!this.currentJob || this.currentJob.jobId !== runtime.jobId) {
        this.stopOutputPolling()
        return
      }

      try {
        if (this.refreshTrainingArtifacts(runtime)) {
          this.emitRoutineJobUpdate(runtime)
        }
      } catch (error) {
        log.warn('Failed to refresh training artifacts:', error)
      }
    }

    poll()
    this.outputPollTimer = setInterval(poll, 2000)
  }

  private stopColabOutputPolling(runtime: JobRuntimeState): void {
    const attempt = this.colabAttempts.get(runtime)
    if (attempt?.pollTimer) {
      clearInterval(attempt.pollTimer)
      delete attempt.pollTimer
    }
  }

  /** The Colab service mirrors the trainer's files to this computer; they are read like a local run's. */
  private startColabOutputPolling(runtime: JobRuntimeState): void {
    const attempt = this.colabAttempts.get(runtime)
    if (!attempt) return
    this.stopColabOutputPolling(runtime)
    const poll = (): void => {
      if (this.colabAttempts.get(runtime) !== attempt) return
      try {
        if (this.refreshTrainingArtifacts(runtime)) {
          this.emitRoutineJobUpdate(runtime)
        }
      } catch (error) {
        log.warn('Failed to refresh Colab training artifacts:', error)
      }
    }
    poll()
    attempt.pollTimer = setInterval(poll, 2000)
  }

  private async prepareLearningConfigForRuntime(
    configPaths: {
      dataConfig: string
      modelConfig: string
      learningConfig: string
    },
    runtime: JobRuntimeState,
    settings: AppSettings,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const torchRuntime = await inspectTorchRuntime(settings, signal)
    signal.throwIfAborted()
    const learningConfigText = readFileSync(configPaths.learningConfig, 'utf-8')
    const learningConfig = JSON.parse(learningConfigText) as {
      train_dataloader?: { pin_memory?: boolean }
      trainer?: { accelerator?: string; devices?: number | string | number[]; max_epochs?: number }
    }

    const trainer = learningConfig.trainer ?? {}
    const acceleratorRequested = trainer.accelerator && trainer.accelerator !== 'auto'
      ? trainer.accelerator
      : chooseAccelerator(torchRuntime)
    runtime.deviceSummary = buildDeviceSummary(torchRuntime, acceleratorRequested)
    trainer.accelerator = acceleratorRequested
    trainer.devices ??= 1
    learningConfig.trainer = trainer
    runtime.plannedEpochs = typeof trainer.max_epochs === 'number' && trainer.max_epochs > 0 ? trainer.max_epochs : null
    runtime.terminalProgress = { ...runtime.terminalProgress, totalEpochs: runtime.plannedEpochs }

    if (acceleratorRequested !== 'gpu' && acceleratorRequested !== 'cuda') {
      const trainDataloader = learningConfig.train_dataloader ?? {}
      trainDataloader.pin_memory = false
      learningConfig.train_dataloader = trainDataloader
    }

    writeFileSync(configPaths.learningConfig, JSON.stringify(learningConfig, null, 2), 'utf-8')

    if (acceleratorRequested !== chooseAccelerator(torchRuntime)) {
      this.appendUserMessage(runtime, `Using preset accelerator "${acceleratorRequested}" with devices ${JSON.stringify(trainer.devices)}.`)
      return
    }

    if (acceleratorRequested === 'gpu' && torchRuntime?.deviceName) {
      this.appendUserMessage(runtime, `CUDA is available. Training will request GPU: ${torchRuntime.deviceName}.`)
      return
    }

    if (acceleratorRequested === 'mps') {
      this.appendUserMessage(runtime, 'Apple Silicon acceleration is available. Training will request MPS.')
      return
    }

    if (torchRuntime?.torchVersion?.includes('+cpu')) {
      this.appendUserMessage(
        runtime,
        `PyTorch ${torchRuntime.torchVersion} is a CPU-only build, so this run will stay on CPU. NAM does not use a separate CUDA flag.`
      )
      return
    }

    if (torchRuntime) {
      this.appendUserMessage(runtime, 'No GPU accelerator is available in this Python environment, so this run will use CPU.')
      return
    }

    this.appendUserMessage(runtime, 'Could not inspect the PyTorch runtime in advance. NAM-BOT will let NAM choose the device automatically.')
  }

  private updateLatestLogLine(runtime: JobRuntimeState, line: string): boolean {
    const trimmed = line.trim()
    if (!trimmed) {
      return false
    }

    const currentSummary = runtime.logSummary ?? {}
    if (currentSummary.latestTerminalLine === trimmed) {
      return false
    }

    const progress: JobTerminalProgress = runtime.terminalProgress ?? {}
    runtime.logSummary = { ...currentSummary, latestTerminalLine: trimmed }

    if (trimmed.includes('GPU available:')) {
      const match = /GPU available:\s*(True|False)(?:\s*\(.*?\))?,\s*used:\s*(True|False)/i.exec(trimmed)
      const usedGpu = match?.[2]?.toLowerCase() === 'true'
      const deviceSummary = runtime.deviceSummary ?? buildDeviceSummary(null, 'auto')
      runtime.deviceSummary = {
        ...deviceSummary,
        acceleratorUsed: usedGpu ? 'gpu' : 'cpu',
        startupMessage: trimmed
      }
      this.appendUserMessage(runtime, usedGpu ? 'Lightning confirmed GPU training has started.' : 'Lightning confirmed this run is using CPU.')
    }

    if (trimmed.includes('You are using a CUDA device')) {
      const deviceMatch = /You are using a CUDA device \('(.*?)'\)/i.exec(trimmed)
      if (deviceMatch) {
        const deviceSummary = runtime.deviceSummary ?? buildDeviceSummary(null, 'auto')
        runtime.deviceSummary = {
          ...deviceSummary,
          acceleratorUsed: 'gpu',
          deviceName: deviceMatch[1]
        }
      }
    }

    const parsedEpochProgress = parseEpochProgressLine(trimmed, runtime.plannedEpochs)
    if (parsedEpochProgress) {
      progress.currentEpoch = parsedEpochProgress.currentEpoch
      const policy = runtime.convergence?.policy ?? runtime.frozenJob.stopping
      progress.totalEpochs = policy?.mode === 'convergence' && policy.maxEpochs == null ? null : parsedEpochProgress.totalEpochs
      progress.currentBatch = parsedEpochProgress.currentBatch
      progress.totalBatches = parsedEpochProgress.totalBatches
      progress.percent = computeOverallProgressPercent(progress)

      if (runtime.currentEpoch !== parsedEpochProgress.currentEpoch) {
        // A restored fixed target can be below the epochs already completed.
        runtime.currentEpoch = parsedEpochProgress.currentEpoch
      }

      const structuredProgressLine = buildStructuredProgressLine(progress)
      if (structuredProgressLine) {
        runtime.logSummary = {
          ...runtime.logSummary,
          latestTerminalLine: trimmed,
          latestStructuredLine: structuredProgressLine
        }
      }
    }

    const timingMatch = /(\d{1,2}:\d{2}(?::\d{2})?)\s*[•·]\s*([\-:0-9]+)\s+([0-9.]+it\/s)/.exec(trimmed)
    if (timingMatch) {
      progress.elapsed = timingMatch[1]
      progress.rate = timingMatch[3].trim()
    }

    runtime.terminalProgress = progress

    if (trimmed.includes('Sanity Checking')) {
      this.appendUserMessage(runtime, 'NAM is running its initial validation checks.')
      runtime.logSummary = {
        ...runtime.logSummary,
        latestStructuredLine: 'Running startup validation checks'
      }
    }

    if (trimmed.includes('Training interrupted by user.')) {
      this.appendUserMessage(runtime, 'NAM acknowledged the stop request and is wrapping up the run.')
    }

    return true
  }

  private clearScheduledProgressUpdate(jobId: string): void {
    const timer = this.progressBroadcastTimers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      this.progressBroadcastTimers.delete(jobId)
    }
  }

  private clearAllScheduledProgressUpdates(): void {
    for (const timer of this.progressBroadcastTimers.values()) {
      clearTimeout(timer)
    }
    this.progressBroadcastTimers.clear()
    if (this.progressPersistenceTimer) {
      clearTimeout(this.progressPersistenceTimer)
      this.progressPersistenceTimer = null
    }
  }

  private scheduleProgressUpdate(runtime: JobRuntimeState): void {
    if (!this.progressBroadcastTimers.has(runtime.jobId)) {
      const broadcastTimer = setTimeout(() => {
        this.progressBroadcastTimers.delete(runtime.jobId)
        if (this.queue.includes(runtime)) {
          this.emit('jobUpdated', runtime)
        }
      }, PROGRESS_BROADCAST_INTERVAL_MS)
      this.progressBroadcastTimers.set(runtime.jobId, broadcastTimer)
    }

    this.scheduleQueueSave()
  }

  private scheduleQueueSave(): void {
    if (this.progressPersistenceTimer) {
      return
    }
    this.progressPersistenceTimer = setTimeout(() => {
      this.progressPersistenceTimer = null
      try {
        this.saveQueue({ backup: false })
      } catch (error) {
        log.error('Failed to persist throttled training progress:', error)
      }
    }, PROGRESS_PERSIST_INTERVAL_MS)
  }

  private emitQueueUpdate(): void {
    this.clearAllScheduledProgressUpdates()
    this.saveQueue()
    this.emit('queueUpdated', this.getQueue())
  }

  private emitJobUpdate(runtime: JobRuntimeState): void {
    this.clearScheduledProgressUpdate(runtime.jobId)
    if (this.progressPersistenceTimer) {
      clearTimeout(this.progressPersistenceTimer)
      this.progressPersistenceTimer = null
    }
    this.saveQueue()
    this.emit('jobUpdated', runtime)
  }

  /** Broadcast a routine change, such as a new ESR point, now; save it with the next throttled save. */
  private emitRoutineJobUpdate(runtime: JobRuntimeState): void {
    this.clearScheduledProgressUpdate(runtime.jobId)
    this.scheduleQueueSave()
    this.emit('jobUpdated', runtime)
  }

  /** Trainer callbacks run inside node-pty events and must never throw; a later save persists this state. */
  private emitProcessJobUpdate(runtime: JobRuntimeState): void {
    try {
      this.emitJobUpdate(runtime)
    } catch (error) {
      log.error('Could not save the job list after a training process event:', error)
      if (!runtime.completionWarnings?.some((warning) => warning.startsWith(QUEUE_SAVE_WARNING))) {
        const reason = error instanceof Error ? error.message : String(error)
        this.appendCompletionWarning(runtime, `${QUEUE_SAVE_WARNING} (${reason}). Training continued; if this repeats, check free disk space and security software for the NAM-BOT data folder.`)
      }
      this.emit('jobUpdated', runtime)
    }
  }

  setSettings(settings: AppSettings): void {
    const previousKey = this.settings ? buildBackendSettingsKey(this.settings) : null
    const nextKey = buildBackendSettingsKey(settings)
    this.settings = settings
    if (previousKey !== nextKey) {
      this.knownNamVersion = null
    }
  }

  private blockRuntimeForPendingA2Diagnostics(runtime: JobRuntimeState, message: string): void {
    runtime.status = 'queued'
    runtime.pid = null
    runtime.queuedAt = new Date().toISOString()
    runtime.startedAt = undefined
    runtime.finishedAt = undefined
    runtime.exitCode = undefined
    runtime.resolvedRunDirectory = null
    runtime.workspaceDirectory = null
    runtime.generatedConfigPaths = undefined
    runtime.terminalLogPath = null
    runtime.publishedTerminalLogPath = null
    runtime.publishedModelPath = null
    runtime.logSummary = {
      latestTerminalLine: null,
      latestStructuredLine: 'Waiting for Diagnostics to confirm the NAM version'
    }
    runtime.terminalProgress = {
      currentEpoch: 0,
      totalEpochs: runtime.plannedEpochs ?? runtime.frozenJob.trainingOverrides.epochs ?? null,
      currentBatch: null,
      totalBatches: null,
      elapsed: null,
      rate: null,
      percent: 0
    }
    runtime.deviceSummary = undefined
    runtime.latencyAlignment = undefined
    runtime.checkpointSummary = undefined
    runtime.esrHistory = undefined
    runtime.stopRequestedAt = undefined
    runtime.stopMode = null
    runtime.errorCategory = 'a2_diagnostics_pending'
    this.appendUserMessage(runtime, message)
  }

  setKnownNamVersion(settings: AppSettings, version: string | null): void {
    if (this.settings && buildBackendSettingsKey(this.settings) !== buildBackendSettingsKey(settings)) return
    this.knownNamVersion = {
      settingsKey: buildBackendSettingsKey(settings),
      version
    }

    const hasBlockedA2Jobs = this.queue.some((runtime) => runtime.errorCategory === 'a2_diagnostics_pending')
    if (hasBlockedA2Jobs && version) {
      void this.startQueue()
    } else if (version && getColabSettings().trainingLocation === 'both' && this.queue.some(canRouteTraining)) {
      this.wakeDispatch()
    }
  }

  /**
   * Diagnostics no longer run at launch, so a run looks up the NAM version itself the first
   * time it needs one. Enqueue validation passes detect=false and never starts a probe.
   */
  private async resolveInstalledNamVersion(settings: AppSettings, detect: boolean): Promise<string | null> {
    const settingsKey = buildBackendSettingsKey(settings)
    if (this.knownNamVersion?.settingsKey === settingsKey && this.knownNamVersion.version) {
      return this.knownNamVersion.version
    }
    if (!detect) {
      return null
    }

    const version = await detectNamVersion(settings)
    const settingsUnchanged = !this.settings || buildBackendSettingsKey(this.settings) === settingsKey
    if (version && settingsUnchanged) {
      this.knownNamVersion = { settingsKey, version }
    }
    return version
  }

  private async assertTrainingRequirements(
    jobSpec: JobSpec,
    settings: AppSettings,
    frozenPreset?: TrainingPresetFile,
    detectNamVersionIfUnknown = false
  ): Promise<void> {
    const preset = frozenPreset ?? getTrainingPresetById(jobSpec.presetId)
    if (!isA2TrainingPreset(preset)) {
      return
    }

    const installedVersion = await this.resolveInstalledNamVersion(settings, detectNamVersionIfUnknown)
    if (!installedVersion) {
      throw new A2DiagnosticsPendingError()
    }

    if (compareVersions(installedVersion, MIN_A2_NAM_VERSION) < 0) {
      throw new Error(
        `A2 training requires neural-amp-modeler ${MIN_A2_NAM_VERSION} or newer. Installed: ${installedVersion}. Run pip install --upgrade "neural-amp-modeler>=${MIN_A2_NAM_VERSION}" in the configured environment, then re-check Diagnostics.`
      )
    }
  }

  async validateJobCanTrain(jobSpec: JobSpec, uploadSignedInAt?: string): Promise<void> {
    if (!this.settings) {
      throw new Error('Cannot validate training requirements because settings are not loaded.')
    }

    if (getColabSettings().trainingLocation !== 'local') {
      this.assertUploadConsent(uploadSignedInAt)
      return
    }

    try {
      await this.assertTrainingRequirements(jobSpec, { ...this.settings })
    } catch (error) {
      if (isA2DiagnosticsPendingError(error)) {
        return
      }
      throw error
    }
  }

  /** A Colab job can only be queued when NAM-BOT is able to start it without the user's help. */
  private assertColabCanTrain(): void {
    const service = getColabService()
    if (!service) {
      throw new Error('Colab training is not available in this copy of NAM-BOT. Choose This computer.')
    }
    if (!getColabSettings().enabled) {
      throw new Error('Colab training is turned off. Restore it in Settings, or choose This computer.')
    }
    if (isColabSigningOut() || service.getAuthState().status !== 'signed-in') {
      throw new Error('Sign in to Google in Settings before queueing, or choose This computer.')
    }
  }

  private hasUploadConsent(signedInAt?: string): boolean {
    const auth = getColabService()?.getAuthState()
    return !isColabSigningOut() && Boolean(signedInAt) && getColabSettings().enabled && auth?.status === 'signed-in' && auth.account.signedInAt === signedInAt
  }

  private assertUploadConsent(signedInAt?: string): void {
    this.assertColabCanTrain()
    if (!this.hasUploadConsent(signedInAt)) {
      throw new Error('Confirm the possible audio upload and compute unit charges with the current Google sign-in.')
    }
  }

  private routeWaitingJob(runtime: JobRuntimeState, target: JobTrainingTarget): void {
    runtime.trainingTarget = target
    runtime.remoteAccount = undefined
    runtime.colab = undefined
    runtime.errorCategory = null
    runtime.outputRootDir = runtime.frozenJob.outputRootDir
    runtime.logSummary = { latestTerminalLine: null, latestStructuredLine: runtime.awaitingColabRelease
      ? 'Waiting for Google to confirm GPU release' : 'Waiting in queue' }
  }

  /** Validate the entire change before touching either persistence or a live attempt. */
  changeTrainingLocation(change: TrainingLocationChange): ColabSettings {
    const settings = getColabSettings()
    const target = change.location
    if (settings.trainingLocation !== change.previous || !['local', 'colab', 'both'].includes(target)) {
      throw new Error('Training location changed. Check the selection and try again.')
    }
    const waiting = this.queue.filter(job => canRouteTraining(job) || (target !== 'local' &&
      this.isResumePendingColabJob(job) && needsUploadApproval(job, change.previous, change.signedInAt)))
    if (target !== 'local') {
      this.assertUploadConsent(change.signedInAt)
      const approved = new Set(change.approvedJobIds)
      if (waiting.some(job => needsUploadApproval(job, change.previous, change.signedInAt) && !approved.has(job.jobId))) {
        throw new Error('The queue changed. Confirm the upload for all waiting jobs and try again.')
      }
      if (waiting.some(job => job.colab?.resumePending && job.remoteAccount && !this.canResumeAccount(job))) {
        throw new Error('Sign in with the original Google account to restart the interrupted Colab job.')
      }
    }
    // Stage changes without touching the live objects captured by callbacks. In
    // particular, cancellation cannot be rolled back after a failed disk write.
    const changes = new Map<JobRuntimeState, JobRuntimeState>()
    for (const runtime of waiting) {
      const next = { ...runtime, uploadSignedInAt: target === 'local' ? undefined : change.signedInAt }
      if (this.colabAttempts.has(runtime)) {
        if (target === 'local') next.awaitingColabRelease = true
      } else if (runtime !== this.currentJob && !runtime.colab?.resumePending) {
        this.routeWaitingJob(next, target)
      }
      changes.set(runtime, next)
    }
    const saved = saveColabSettings({ ...settings, trainingLocation: target })
    try {
      if (changes.size) this.saveQueue({ entries: this.queue.map(job => changes.get(job) ?? job) })
    } catch (error) {
      saveColabSettings(settings)
      throw error
    }
    setColabSettings(saved)
    for (const [runtime, next] of changes) {
      Object.assign(runtime, next)
      if (runtime === this.currentJob) {
        if (target === 'colab' || (target === 'both' && runtime.status === 'queued' && !this.canTrainBothLocally(runtime))) {
          this.redirectLocal = true
          this.activePreparationAbortController?.abort()
        }
      } else if (target === 'local') {
        const attempt = this.colabAttempts.get(runtime)
        if (attempt) this.redirectColab(attempt)
      }
    }
    getColabService()?.updateSettings(saved)
    if (changes.size) this.emit('queueUpdated', this.getQueue())
    // Startup reattachment runs outside normal dispatch. Once a verified run
    // loses its GPU, explicit approval can resume it unless the queue is paused.
    if (!this.controlState.pauseReason && target !== 'local' && waiting.some(job => this.isResumePendingColabJob(job))) {
      this.dispatchEnabled = true
    }
    this.wakeDispatch()
    return saved
  }

  private redirectColab(attempt: ColabAttempt): void {
    attempt.rerouting = true
    attempt.runtime.awaitingColabRelease = true
    attempt.cancel.abort()
  }

  private wakeDispatch(): void {
    if (this.dispatchEnabled && !this.controlState.pauseReason && !this.shuttingDown) {
      void this.startQueue().catch((error: unknown) => log.error('Could not schedule queued jobs:', error))
    }
  }

  getQueue(): JobRuntimeState[] {
    return [...this.queue]
  }

  /**
   * The run in progress. With a job ID, the run in progress with that ID on either lane;
   * without one, the local run, or the Colab run when nothing trains locally.
   */
  getCurrentJob(jobId?: string): JobRuntimeState | null {
    if (jobId !== undefined) {
      if (this.currentJob?.jobId === jobId) return this.currentJob
      return this.cloudJob(jobId) ?? null
    }
    return this.currentJob ?? this.colabAttempts.keys().next().value ?? null
  }

  private cloudJob(id: string): JobRuntimeState | undefined {
    return [...this.colabAttempts.keys()].find(job => job.jobId === id)
  }

  isQueueProcessing(): boolean {
    return this.isRunning || this.colabAttempts.size > 0
  }

  getControlState(): QueueControlState {
    return { ...this.controlState }
  }

  private setPauseReason(pauseReason: QueueControlState['pauseReason']): void {
    const nextState = { pauseReason }
    // A failed pause write must still block launches; a failed resume write must not open the gate.
    if (pauseReason) this.controlState = nextState
    atomicWriteJsonSync(queueControlPath, nextState)
    this.controlState = nextState
    this.emit('queueControlUpdated', this.getControlState())
  }

  async resumeQueue(terminationConfirmed = false): Promise<void> {
    if (this.controlState.pauseReason === 'termination_unconfirmed' && !terminationConfirmed) {
      throw new Error('Confirm that the previous training process has stopped before resuming the queue.')
    }
    this.setPauseReason(null)
    this.unconfirmedController = null
    void this.startQueue().catch((error: unknown) => log.error('Queue resume failed:', error))
  }

  private createQueuedRuntime(jobSpec: JobSpec, presetSnapshot?: TrainingPresetFile, uploadSignedInAt?: string): JobRuntimeState {
    const frozenPreset = structuredClone(presetSnapshot ?? getTrainingPresetById(jobSpec.presetId))
    const plannedEpochs = getPlannedJobEpochLimit(jobSpec, frozenPreset)
    const trainingTarget = getColabSettings().trainingLocation
    if (trainingTarget !== 'local') this.assertUploadConsent(uploadSignedInAt)
    return {
      jobId: jobSpec.id,
      jobName: jobSpec.name,
      status: 'queued',
      pid: null,
      trainingTarget,
      ...(trainingTarget !== 'local' ? { uploadSignedInAt: uploadSignedInAt } : {}),
      ...(trainingTarget === 'colab' ? { colab: createColabState() } : {}),
      frozenJob: { ...cloneJobSpec(jobSpec), stopping: normalizeStoppingPolicyForTraining(jobSpec.stopping) },
      frozenPreset,
      completionWarnings: [],
      queuedAt: new Date().toISOString(),
      plannedEpochs,
      currentEpoch: 0,
      outputRootDir: jobSpec.outputRootDir,
      terminalLogPath: null,
      publishedTerminalLogPath: null,
      publishedModelPath: null,
      terminalProgress: {
        currentEpoch: 0,
        totalEpochs: plannedEpochs,
        currentBatch: null,
        totalBatches: null,
        elapsed: null,
        rate: null,
        percent: 0
      },
      latencyAlignment: createInitialLatencyAlignment(jobSpec, frozenPreset),
      userMessages: [trainingTarget === 'colab'
        ? 'Job queued and waiting to train on Google Colab.'
        : 'Job queued and waiting for training to start.'],
      stopMode: null,
      logSummary: {
        latestTerminalLine: null,
        latestStructuredLine: trainingTarget === 'colab' ? 'Waiting in queue for Colab' : 'Waiting in queue'
      }
    }
  }

  addToQueue(jobSpec: JobSpec, presetSnapshot?: TrainingPresetFile, uploadSignedInAt?: string): JobRuntimeState {
    const runtime = this.createQueuedRuntime(jobSpec, presetSnapshot, uploadSignedInAt)
    this.queue.push(runtime)
    try {
      this.emitQueueUpdate()
    } catch (error) {
      this.queue.pop()
      throw error
    }
    log.info('Job added to queue:', jobSpec.id)
    return runtime
  }

  addManyToQueue(jobSpecs: JobSpec[], uploadSignedInAt?: string): JobRuntimeState[] {
    const runtimes = jobSpecs.map((jobSpec) => this.createQueuedRuntime(jobSpec, undefined, uploadSignedInAt))
    const previousQueue = this.queue
    this.queue = [...previousQueue, ...runtimes]
    try {
      this.emitQueueUpdate()
    } catch (error) {
      this.queue = previousQueue
      throw error
    }
    log.info('Jobs added to queue:', runtimes.map((runtime) => runtime.jobId))
    return runtimes
  }

  removeQueueItem(jobId: string): void {
    const index = this.queue.findIndex((jobRuntime) => jobRuntime.jobId === jobId)
    if (index < 0) {
      return
    }

    if (ACTIVE_JOB_STATUSES.includes(this.queue[index].status)) {
      return
    }

    const removed = this.queue[index]
    this.statistics.record([removed])
    this.queue.splice(index, 1)
    this.emitQueueUpdate()
    this.cancelRemovedJobWork(removed)
  }

  /**
   * A job can still be queued while checking the local NAM version, waiting for a GPU,
   * or reconnecting to a previous Colab run. Stop only the work for the removed job.
   */
  private cancelRemovedJobWork(runtime: JobRuntimeState): void {
    if (this.currentJob === runtime) {
      log.info('Selected job was removed from the queue before training started:', runtime.jobId)
      this.activePreparationAbortController?.abort()
    }

    const attempt = this.colabAttempts.get(runtime)
    if (!attempt && !runtime.colab?.resumePending) return
    if (attempt) {
      attempt.abandoned = true
      attempt.cancel.abort()
    }
    const service = getColabService()
    if (service) {
      void service.cancelJob(runtime.jobId).catch((error: unknown) => log.warn('Could not cancel the Colab job that left the queue:', error))
    }
    attempt?.release()
  }

  tagQueueItemBatch(jobId: string, batchId: string, batchSourceName: string): JobRuntimeState | null {
    const runtime = this.queue.find((jobRuntime) => jobRuntime.jobId === jobId)
    if (!runtime) {
      return null
    }

    const previousBatchId = runtime.frozenJob.batchId
    const previousBatchSourceName = runtime.frozenJob.batchSourceName
    runtime.frozenJob.batchId = batchId
    runtime.frozenJob.batchSourceName = batchSourceName
    try {
      this.emitQueueUpdate()
    } catch (error) {
      runtime.frozenJob.batchId = previousBatchId
      runtime.frozenJob.batchSourceName = previousBatchSourceName
      throw error
    }
    return runtime
  }

  unqueueJob(jobId: string): JobSpec | null {
    const index = this.queue.findIndex((jobRuntime) => jobRuntime.jobId === jobId)
    if (index < 0) {
      return null
    }

    const runtime = this.queue[index]
    if (!QUEUED_JOB_STATUSES.includes(runtime.status)) {
      return null
    }

    this.queue.splice(index, 1)
    try {
      this.emitQueueUpdate()
    } catch (error) {
      this.queue.splice(index, 0, runtime)
      throw error
    }
    this.cancelRemovedJobWork(runtime)
    return cloneJobSpec(runtime.frozenJob)
  }

  unqueueAll(): JobSpec[] {
    const restoredDrafts: JobSpec[] = []
    const removed: JobRuntimeState[] = []
    const previousQueue = this.queue
    this.queue = this.queue.filter((runtime) => {
      if (QUEUED_JOB_STATUSES.includes(runtime.status)) {
        restoredDrafts.push(cloneJobSpec(runtime.frozenJob))
        removed.push(runtime)
        return false
      }
      return true
    })
    try {
      this.emitQueueUpdate()
    } catch (error) {
      this.queue = previousQueue
      throw error
    }
    for (const runtime of removed) this.cancelRemovedJobWork(runtime)
    return restoredDrafts
  }

  private resetRuntimeForRetry(runtime: JobRuntimeState): void {
    runtime.status = 'queued'
    runtime.pid = null
    runtime.queuedAt = new Date().toISOString()
    runtime.startedAt = undefined
    runtime.finishedAt = undefined
    runtime.currentEpoch = 0
    runtime.exitCode = undefined
    runtime.resolvedRunDirectory = null
    runtime.workspaceDirectory = null
    runtime.generatedConfigPaths = undefined
    runtime.terminalLogPath = null
    runtime.publishedTerminalLogPath = null
    runtime.publishedModelPath = null
    runtime.logSummary = undefined
    runtime.terminalProgress = undefined
    runtime.deviceSummary = undefined
    runtime.latencyAlignment = undefined
    runtime.checkpointSummary = undefined
    runtime.esrHistory = undefined
    runtime.stopRequestedAt = undefined
    runtime.stopMode = null
    runtime.errorCategory = null
    runtime.userMessages = ['Retry requested. Job re-queued and waiting for training to start.']
  }

  /**
   * Claim in queue order, with one local trainer and up to two Colab trainers.
   */
  async startQueue(): Promise<void> {
    if (this.shuttingDown || this.controlState.pauseReason || !this.settings) return
    this.dispatchEnabled = true
    const service = getColabService()
    if (service && !this.stopLocationWatch) {
      let cleanupPending = service.getStatus().cleanupPending
      let ready = service.getStatus().parallelReady
      let dispatchReady = service.getStatus().dispatchReady
      const offStatus = service.onStatus(status => {
        const cleared = (cleanupPending && !status.cleanupPending) || (!ready && status.parallelReady) ||
          (!dispatchReady && status.dispatchReady)
        cleanupPending = status.cleanupPending
        ready = status.parallelReady
        dispatchReady = status.dispatchReady
        if (this.colabAttempts.size > effectiveColabLimit(getColabSettings(), service.getAuthState())) {
          for (const attempt of [...this.colabAttempts.values()].slice(1)) {
            if (!attempt.rerouting && canRouteTraining(attempt.runtime)) this.redirectColab(attempt)
          }
        }
        if (cleared) {
          queueMicrotask(() => this.wakeDispatch())
        }
      })
      const offAuth = service.onAuthState(() => {
        for (const attempt of this.colabAttempts.values()) {
          if (canRouteTraining(attempt.runtime) && !this.hasUploadConsent(attempt.runtime.uploadSignedInAt)) {
            this.redirectColab(attempt)
          }
        }
        this.wakeDispatch()
      })
      this.stopLocationWatch = () => { offStatus(); offAuth() }
    }
    if (service && !service.getStatus().cleanupPending) {
      for (const job of this.queue) {
        if (job.awaitingColabRelease && !this.colabAttempts.has(job)) delete job.awaitingColabRelease
      }
    }
    // Probe once per batch before deciding an idle tie. Neither lane can claim
    // a flexible entry during the probe, including on concurrent starts.
    if (getColabSettings().trainingLocation === 'both' &&
      this.queue.some(canRouteTraining) && !this.knownNamVersion?.version) {
      this.bothProbe ??= this.resolveInstalledNamVersion(this.settings, true)
        .then(() => undefined)
        .catch((error: unknown) => { log.warn('Local NAM unavailable for Both jobs:', error) })
        .finally(() => { this.bothProbe = null })
      await this.bothProbe
    }
    await Promise.all([this.runLocalLane(), this.runColabLane()])
  }

  private isQueuedFor(runtime: JobRuntimeState, target: 'local' | 'colab' | 'both'): boolean {
    return runtime.status === 'queued' && getRuntimeTrainingTarget(runtime) === target
  }

  private canTrainBothLocally(runtime: JobRuntimeState): boolean {
    const version = this.knownNamVersion?.version
    return Boolean(version && runtime.frozenPreset && (!isA2TrainingPreset(runtime.frozenPreset) ||
      compareVersions(version, MIN_A2_NAM_VERSION) >= 0))
  }

  private flexible(runtime: JobRuntimeState): boolean {
    return !this.bothProbe && this.isQueuedFor(runtime, 'both') && canRouteTraining(runtime)
  }

  private unclaimed(runtime: JobRuntimeState): boolean {
    return runtime !== this.currentJob && !this.cloudJob(runtime.jobId) && !runtime.awaitingColabRelease &&
      runtime.status === 'queued' && canRouteTraining(runtime)
  }

  private nextLocalJob(): JobRuntimeState | undefined {
    return this.queue.find(runtime => this.unclaimed(runtime) && (this.isQueuedFor(runtime, 'local') ||
      (this.flexible(runtime) && this.canTrainBothLocally(runtime))))
  }

  /** Persist the claim before either lane awaits preparation or a GPU. */
  private claim(runtime: JobRuntimeState, target: 'local' | 'colab'): void {
    if (!this.isQueuedFor(runtime, 'both')) return
    runtime.trainingTarget = target
    try {
      this.saveQueue()
    } catch (error) {
      runtime.trainingTarget = 'both'
      throw error
    }
  }

  private isResumePendingColabJob(runtime: JobRuntimeState): boolean {
    return this.isQueuedFor(runtime, 'colab') && runtime.colab?.resumePending === true
  }

  private canResumeAccount(runtime: JobRuntimeState): boolean {
    const auth = getColabService()?.getAuthState()
    if (auth?.status !== 'signed-in' || isColabSigningOut()) return false
    if (runtime.remoteAccount) return runtime.remoteAccount === accountFingerprint(auth.account.email)
    // A legacy session can still prove it has the exact live job. Fresh
    // execution is gated separately, even when the account matches.
    return true
  }

  /**
   * The next Colab job to hand over. A run that is still alive on Colab after a restart is
   * reconnected first and even while the queue is paused: reconnecting starts nothing new.
   */
  private nextColabJob(): JobRuntimeState | undefined {
    const service = getColabService()
    if (!service || isColabSigningOut() || !getColabSettings().enabled ||
      service.getAuthState().status !== 'signed-in') return undefined
    const ready = (runtime: JobRuntimeState): boolean => service.canRunJob?.(runtime.jobId) ?? true
    const reattach = this.queue.find(runtime => !this.cloudJob(runtime.jobId) && this.colabReattachIds.has(runtime.jobId) &&
      this.isResumePendingColabJob(runtime) && ready(runtime))
    // Following an existing process consumes no new GPU, even after a limit reduction.
    const limit = reattach && service.canRunJob ? 2 : effectiveColabLimit(getColabSettings(), service.getAuthState())
    if (this.colabAttempts.size >= limit || (!reattach && !service.canRunJob && service.getStatus().cleanupPending)) return undefined
    const interrupted = reattach ?? this.queue.find(runtime => !this.cloudJob(runtime.jobId) && this.isResumePendingColabJob(runtime))
    if (interrupted) {
      if (!reattach && (this.controlState.pauseReason || !this.hasUploadConsent(interrupted.uploadSignedInAt))) return undefined
      return this.canResumeAccount(interrupted) && ready(interrupted) ? interrupted : undefined
    }
    if (this.controlState.pauseReason || !this.dispatchEnabled || getColabSettings().trainingLocation === 'local') return undefined
    const next = this.queue.find(runtime => this.unclaimed(runtime) && this.hasUploadConsent(runtime.uploadSignedInAt) &&
      (this.isQueuedFor(runtime, 'colab') || this.flexible(runtime)))
    return next && ready(next) ? next : undefined
  }

  /** The restart pause protects waiting jobs; with none left it would only block the next job. */
  private clearRestartPauseIfNothingWaits(): void {
    if (this.controlState.pauseReason !== 'restart' || this.queue.some((runtime) => QUEUED_JOB_STATUSES.includes(runtime.status))) return
    try {
      this.setPauseReason(null)
    } catch (error) {
      log.warn('Could not clear the restart pause:', error)
    }
  }

  /**
   * After a restart: asks the Colab service which interrupted runs are still alive and
   * reconnects to those at once, without waiting for Resume Queue, because their GPU keeps
   * training (and, on paid accounts, costing) either way. Runs the service does not name
   * stay queued for Resume Queue, so nothing starts a fresh run unprompted.
   * Returns the job IDs it is reconnecting to.
   */
  async reattachInterruptedColabJobs(): Promise<string[]> {
    if (this.shuttingDown || !this.settings || !this.queue.some((runtime) => this.isResumePendingColabJob(runtime))) return []
    const service = getColabService()
    if (!service || !getColabSettings().enabled || service.getAuthState().status !== 'signed-in') return []
    let resumableIds: string[]
    try {
      resumableIds = await service.getResumableJobs()
    } catch (error) {
      log.warn('Could not ask Colab which interrupted runs are still alive:', error)
      return []
    }
    if (this.shuttingDown) return []
    const reattaching: string[] = []
    for (const runtime of this.queue) {
      if (!resumableIds.includes(runtime.jobId) || !this.isResumePendingColabJob(runtime) || this.colabAttempts.has(runtime)) continue
      if (!this.canResumeAccount(runtime)) continue
      if (this.colabReattachIds.has(runtime.jobId)) continue
      this.colabReattachIds.add(runtime.jobId)
      runtime.logSummary = { ...runtime.logSummary, latestStructuredLine: 'Reconnecting to Colab' }
      this.appendUserMessage(runtime, 'This run is still training on Colab. NAM-BOT is reconnecting to it.')
      reattaching.push(runtime.jobId)
    }
    if (reattaching.length === 0) return []
    log.info('Reconnecting to Colab runs that survived the restart:', reattaching)
    void this.runColabLane().catch((error: unknown) => log.error('Reconnecting to Colab failed:', error))
    return reattaching
  }

  /**
   * Call once at app start. The Colab service and the Google sign-in are restored a moment
   * after the queue loads, so this waits for both and then reconnects interrupted runs.
   * When Colab cannot be reached at that moment, the service keeps looking for its runtime
   * and reports the run it finds; the watch reconnects then, for as long as a run waits.
   */
  watchForColabReattach(pollMs = 1000, giveUpAfterMs = 120_000): void {
    if (this.stopColabReattachWatch || !this.queue.some((runtime) => this.isResumePendingColabJob(runtime))) return
    const startedAt = Date.now()
    let timer: NodeJS.Timeout | null = null
    let unsubscribe: (() => void) | null = null
    let unsubscribeStatus: (() => void) | null = null
    const stop = (): void => {
      if (timer) clearTimeout(timer)
      unsubscribe?.()
      unsubscribeStatus?.()
      timer = null
      unsubscribe = null
      unsubscribeStatus = null
      this.stopColabReattachWatch = null
    }
    const reattach = (): void => {
      void this.reattachInterruptedColabJobs().catch((error: unknown) => log.error('Reconnecting to Colab failed:', error))
    }
    const check = (): void => {
      timer = null
      if (this.shuttingDown || !this.queue.some((runtime) => this.isResumePendingColabJob(runtime))) {
        stop()
        return
      }
      const service = getColabService()
      if (!service) {
        if (Date.now() - startedAt >= giveUpAfterMs) {
          stop()
          return
        }
        timer = setTimeout(check, pollMs)
        timer.unref()
        return
      }
      if (service.getAuthState().status === 'signed-in') {
        unsubscribe?.()
        unsubscribe = null
        // The service holds a run it found from before the restart as "GPU ready" under the
        // job's ID while it waits for that job. Offline at startup, that comes later.
        unsubscribeStatus ??= service.onStatus((status) => {
          if (this.shuttingDown || !this.queue.some((runtime) => this.isResumePendingColabJob(runtime))) {
            stop()
            return
          }
          if ((status.sessions ?? [status]).some(entry => entry.phase === 'keeping-warm' && entry.jobId &&
            !this.colabReattachIds.has(entry.jobId) && !this.cloudJob(entry.jobId) &&
            this.queue.some(runtime => runtime.jobId === entry.jobId && this.isResumePendingColabJob(runtime)))) reattach()
        })
        reattach()
        return
      }
      // Signed out or still restoring the sign-in: reconnect as soon as the account is back.
      unsubscribe ??= service.onAuthState((state) => {
        if (state.status === 'signed-in') check()
      })
    }
    this.stopColabReattachWatch = stop
    check()
  }

  private async runColabLane(): Promise<void> {
    const startedBatch = this.colabWorkers.size === 0
    const workers: Promise<void>[] = []
    // The second worker may start later, when the first GPU is assigned or
    // a cooldown expires. Keep the original startQueue pending through both.
    while (workers.length < 2 && !this.shuttingDown && this.settings && this.nextColabJob()) {
      const worker = this.runColabWorker().finally(() => this.colabWorkers.delete(worker))
      this.colabWorkers.add(worker)
      workers.push(worker)
    }
    await Promise.all(workers)
    if (startedBatch) {
      while (this.colabWorkers.size) await Promise.all(this.colabWorkers)
    }
  }

  private async runColabWorker(): Promise<void> {
    try {
      while (true) {
        if (this.shuttingDown) break
        const runtime = this.nextColabJob()
        if (!runtime) break
        this.claim(runtime, 'colab')
        this.colabReattachIds.delete(runtime.jobId)

        const jobSpec = cloneJobSpec(runtime.frozenJob)
        jobSpec.stopping = normalizeStoppingPolicyForTraining(jobSpec.stopping)
        runtime.frozenJob.stopping = { ...jobSpec.stopping }
        runtime.jobName = jobSpec.name
        runtime.plannedEpochs = runtime.frozenPreset ? getPlannedJobEpochLimit(jobSpec, runtime.frozenPreset) : null
        let redirected = false
        try {
          await this.runColabJob(jobSpec, runtime)
        } catch (error) {
          log.error('Colab job ended with an unexpected error:', error)
        } finally {
          this.stopColabOutputPolling(runtime)
          redirected = Boolean(this.colabAttempts.get(runtime)?.rerouting)
          this.colabAttempts.delete(runtime)
        }
        if (redirected && this.queue.includes(runtime) && canRouteTraining(runtime) && !this.shuttingDown) {
          this.discardUnusedColabWorkspace(runtime)
          if (!getColabService()?.getStatus().cleanupPending) delete runtime.awaitingColabRelease
          this.routeWaitingJob(runtime, getColabSettings().trainingLocation)
          this.emitJobUpdate(runtime)
          this.localLaneKicks.push(this.runLocalLane())
          continue
        }
        if (this.queue.includes(runtime) && this.isQueuedFor(runtime, 'local')) {
          this.localLaneKicks.push(this.runLocalLane())
        }
        // Whatever happened, a job never stays "waiting for Colab" with nobody working on it.
        if (!this.shuttingDown && this.queue.includes(runtime) && this.isQueuedFor(runtime, 'colab') &&
          !(runtime.colab?.resumePending && runtime.errorCategory === COLAB_RESUME_CATEGORY)) {
          runtime.status = 'failed'
          runtime.finishedAt = new Date().toISOString()
          runtime.startedAt ??= runtime.finishedAt
          runtime.errorCategory = COLAB_FAILED_CATEGORY
          if (runtime.colab) runtime.colab.waitingForGpu = false
          this.appendUserMessage(runtime, 'Colab training ended without a result. Check the NAM-BOT log, then use Create Draft to train again.')
          this.emitJobUpdate(runtime)
        }
        if (!this.shuttingDown) this.clearRestartPauseIfNothingWaits()
      }
    } finally {
      if (!this.shuttingDown) {
        try {
          this.emitQueueUpdate()
        } catch (error) {
          log.error('Could not save the job list after the Colab lane stopped:', error)
        }
      }
    }
    const kicks = this.localLaneKicks
    this.localLaneKicks = []
    await Promise.allSettled(kicks)
  }

  private async runLocalLane(): Promise<void> {
    if (this.isRunning || this.queue.length === 0 || this.controlState.pauseReason || this.shuttingDown) {
      return
    }

    if (!this.settings) {
      log.error('Cannot start queue: settings not set')
      return
    }

    this.isRunning = true
    try {
      while (true) {
        if (this.controlState.pauseReason || this.shuttingDown) break
        const runtime = this.nextLocalJob()
        if (!runtime) {
          const attempt = [...this.colabAttempts.values()].find(entry => entry.localReady && !entry.abandoned &&
            !entry.rerouting && canRouteTraining(entry.runtime) && this.canTrainBothLocally(entry.runtime))
          if (getColabSettings().trainingLocation === 'both' && attempt?.localReady && !attempt.abandoned &&
            !attempt.rerouting && canRouteTraining(attempt.runtime) &&
            this.canTrainBothLocally(attempt.runtime)) attempt.localReady.abort()
          break
        }

        this.claim(runtime, 'local')
        const jobSpec = cloneJobSpec(runtime.frozenJob)
        jobSpec.stopping = normalizeStoppingPolicyForTraining(jobSpec.stopping)
        runtime.frozenJob.stopping = { ...jobSpec.stopping }
        runtime.jobName = jobSpec.name
        runtime.plannedEpochs = runtime.frozenPreset ? getPlannedJobEpochLimit(jobSpec, runtime.frozenPreset) : null
        runtime.outputRootDir = jobSpec.outputRootDir
        this.currentJob = runtime
        this.redirectLocal = false
        runtime.localPreflight = true
        let result: RunJobResult
        try {
          result = await this.runJob(jobSpec, runtime)
        } finally {
          delete runtime.localPreflight
          this.currentJob = null
        }
        if (this.redirectLocal && !this.shuttingDown && this.queue.includes(runtime) && canRouteTraining(runtime)) {
          this.routeWaitingJob(runtime, getColabSettings().trainingLocation)
          this.emitJobUpdate(runtime)
          this.wakeDispatch()
        }
        if (result === 'blocked') {
          break
        }
      }
    } finally {
      this.activeController = null
      this.stopOutputPolling()
      this.isRunning = false
      this.emitQueueUpdate()
    }
  }

  private async runJob(jobSpec: JobSpec, runtime: JobRuntimeState): Promise<RunJobResult> {
    this.esrHistoryReader = null
    const runSettings = this.settings ? { ...this.settings } : null
    const preparationAbortController = new AbortController()
    this.activePreparationAbortController = preparationAbortController

    try {
      if (!runSettings) {
        throw new Error('Cannot start training because settings are not loaded.')
      }

      // Check before preparing a workspace: a run that is blocked until Diagnostics
      // confirms NAM must not leave an empty workspace or repeat its notification.
      const signal = preparationAbortController.signal
      // The version probe is read-only and may outlive this claim. Latency
      // analysis below owns workspace files and must settle before handoff.
      let interrupt = (): void => undefined
      const interrupted = new Promise<void>(resolve => { interrupt = resolve })
      signal.addEventListener('abort', interrupt, { once: true })
      try {
        await Promise.race([this.assertTrainingRequirements(jobSpec, runSettings, runtime.frozenPreset, true), interrupted])
      } finally {
        signal.removeEventListener('abort', interrupt)
      }
      preparationAbortController.signal.throwIfAborted()

      const workspaceId = uuidv4()
      const workspaceRoot = resolveWorkspaceRoot(runSettings)
      const workspaceDir = join(workspaceRoot, workspaceId)
      const terminalPath = join(workspaceDir, 'terminal.log')
      this.artifactBaselines.set(jobSpec.id, snapshotTrainingArtifacts(jobSpec.outputRootDir))

    if (!existsSync(workspaceDir)) {
      mkdirSync(workspaceDir, { recursive: true })
    }

    runtime.status = 'preparing'
    runtime.startedAt = new Date().toISOString()
    runtime.finishedAt = undefined
    runtime.exitCode = undefined
    runtime.errorCategory = null
    runtime.completionWarnings = []
    runtime.currentEpoch = 0
    runtime.workspaceDirectory = workspaceDir
    runtime.resolvedRunDirectory = null
    runtime.outputRootDir = jobSpec.outputRootDir
    runtime.terminalLogPath = terminalPath
    runtime.publishedTerminalLogPath = null
    runtime.publishedModelPath = null
    runtime.logSummary = {
      latestTerminalLine: null,
      latestStructuredLine: 'Preparing NAM training environment'
    }
    runtime.terminalProgress = {
      currentEpoch: 0,
      totalEpochs: runtime.plannedEpochs ?? null,
      currentBatch: null,
      totalBatches: null,
      elapsed: null,
      rate: null,
      percent: 0
    }
    runtime.latencyAlignment = createInitialLatencyAlignment(jobSpec, runtime.frozenPreset)
    runtime.checkpointSummary = undefined
    runtime.esrHistory = []
    runtime.convergence = undefined
    runtime.trainingControlReady = false
    runtime.modelExportPending = false
    runtime.modelExports = []
    runtime.trainingReports = []
    runtime.finalReportEvidence = undefined
    runtime.finishedEarly = false
    this.esrHistoryReader = new EsrHistoryReader(join(workspaceDir, TRAINING_METRICS_FILENAME))
    runtime.stopRequestedAt = undefined
    runtime.stopMode = null
    writeFileSync(terminalPath, '', 'utf-8')
    if (runtime.latencyAlignment.mode === 'manual') {
      const delaySamples = runtime.latencyAlignment.delaySamples ?? 0
      this.appendUserMessage(runtime, `Using manual latency delay: ${formatLatencySamples(delaySamples)}.`, { persistToTerminalLog: true })
    }
    this.emitJobUpdate(runtime)

    const transcriptAccumulator: TranscriptAccumulator = { currentLine: '' }

    const waitForCompletion = async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (runtime.status === 'finalizing' || runtime.status === 'failed' || runtime.status === 'canceled') {
            clearInterval(checkInterval)
            resolve()
          }
        }, 250)
      })
    }

    const runTrainingProcess = async (configPaths: {
      dataConfig: string
      modelConfig: string
      learningConfig: string
    }): Promise<void> => {
      let controller: TrainingProcessController | null = null
      const acceptsProcessEvents = (): boolean => this.currentJob === runtime
        && (runtime.status === 'preparing' || runtime.status === 'running' || runtime.status === 'stopping')

      controller = await runNamFull(
        runSettings,
        {
          dataConfigPath: configPaths.dataConfig,
          modelConfigPath: configPaths.modelConfig,
          learningConfigPath: configPaths.learningConfig,
          outputRootDir: jobSpec.outputRootDir,
          noShow: true,
          noPlots: true,
          cwd: workspaceDir
        },
        {
          onTerminalData: (chunk) => {
            if (!acceptsProcessEvents()) return
            const lines = this.processTerminalChunk(runtime, transcriptAccumulator, chunk, false)
            let changed = false
            for (const line of lines) {
              changed = this.updateLatestLogLine(runtime, line) || changed
            }
            if (changed) {
              this.scheduleProgressUpdate(runtime)
            }
          },
          onStarted: (pid) => {
            if (!acceptsProcessEvents()) return
            runtime.pid = pid
            runtime.status = 'running'
            this.startOutputPolling(runtime)
            this.emitProcessJobUpdate(runtime)
          },
          onExit: (code) => {
            if (!acceptsProcessEvents()) return
            log.info(`PTY exited for job ${runtime.jobId} with code ${code}`)
            this.stopOutputPolling()
            this.refreshEsrHistory(runtime)
            const trailingLines = this.processTerminalChunk(runtime, transcriptAccumulator, '', true)
            for (const line of trailingLines) {
              this.updateLatestLogLine(runtime, line)
            }
            this.settleTrainerExit(runtime, code)

            this.activeController = null
            this.syncPublishedTerminalLog(runtime)
            this.emitProcessJobUpdate(runtime)
          },
          onError: (err) => {
            if (!acceptsProcessEvents()) return
            this.stopOutputPolling()
            this.refreshEsrHistory(runtime)
            runtime.pid = null
            runtime.finishedAt = new Date().toISOString()
            runtime.status = runtime.stopMode ? 'canceled' : 'failed'
            runtime.errorCategory = runtime.stopMode ? 'stopped_by_user' : 'process_launch_failed'
            this.appendUserMessage(runtime, `Training process error: ${err.message}`)
            this.activeController = null
            this.syncPublishedTerminalLog(runtime)
            this.emitProcessJobUpdate(runtime)
          }
        },
        preparationAbortController.signal
      )

      if (acceptsProcessEvents()) this.activeController = controller
      await waitForCompletion()
    }

      preparationAbortController.signal.throwIfAborted()
      const preset = runtime.frozenPreset ?? getTrainingPresetById(jobSpec.presetId)
      runtime.frozenPreset = preset
      const latencyLocked = preset.lockedJobFields.includes('latencySamples')
      let jobSpecForConfig = jobSpec

      if (jobSpec.trainingOverrides.latencyMode === 'auto' && !latencyLocked) {
        runtime.latencyAlignment = {
          mode: 'auto',
          status: 'auto_pending',
          delaySamples: null,
          inputVersion: null,
          message: 'Running NAM latency analyzer.'
        }
        this.appendUserMessage(runtime, 'Auto-aligning input/output latency with the NAM analyzer...', { persistToTerminalLog: true })
        runtime.logSummary = {
          ...runtime.logSummary,
          latestStructuredLine: 'Auto-aligning latency'
        }
        this.emitJobUpdate(runtime)

        const latencyAnalysis = await analyzeNamLatency(
          runSettings,
          jobSpec.inputAudioPath,
          jobSpec.outputAudioPath,
          preparationAbortController.signal
        )
        preparationAbortController.signal.throwIfAborted()
        if (!latencyAnalysis.ok || latencyAnalysis.recommendedLatency == null) {
          const failureReason = latencyAnalysis.errorMessage ?? 'NAM could not calculate a recommended delay. Switch latency to Manual and enter a value, or use a recognized NAM standard input file.'
          const failureMessage = `Auto latency alignment failed: ${failureReason}`
          runtime.latencyAlignment = {
            mode: 'auto',
            status: 'auto_failed',
            delaySamples: null,
            inputVersion: latencyAnalysis.inputVersion,
            message: failureReason
          }
          this.appendUserMessage(runtime, failureMessage, { persistToTerminalLog: true })
          throw new Error(
            failureMessage
          )
        }

        const resolvedLatencySamples = Math.round(latencyAnalysis.recommendedLatency)
        jobSpecForConfig = {
          ...jobSpec,
          trainingOverrides: {
            ...jobSpec.trainingOverrides,
            latencySamples: resolvedLatencySamples
          }
        }

        const versionLabel = formatLatencyAnalysisVersion(latencyAnalysis.inputVersion)
        const alignmentMessage = `Auto-aligned latency${versionLabel}: ${formatLatencySamples(resolvedLatencySamples)}.`
        runtime.latencyAlignment = {
          mode: 'auto',
          status: 'auto_applied',
          delaySamples: resolvedLatencySamples,
          inputVersion: latencyAnalysis.inputVersion,
          message: alignmentMessage
        }
        this.appendUserMessage(runtime, alignmentMessage, { persistToTerminalLog: true })

        if (latencyAnalysis.warnings?.matchesLookahead) {
          this.appendUserMessage(runtime, 'Latency warning: the detected delay matched NAM analyzer lookahead, which can indicate unusual capture data.', { persistToTerminalLog: true })
        }
        if (latencyAnalysis.warnings?.disagreementTooHigh) {
          this.appendUserMessage(runtime, 'Latency warning: detected responses disagreed more than expected. If the model sounds wrong, try measuring latency manually.', { persistToTerminalLog: true })
        }
      } else if (jobSpec.trainingOverrides.latencyMode === 'auto' && latencyLocked) {
        const lockedLatencySamples = getPresetLockedLatencySamples(preset)
        const lockedDelaySuffix = lockedLatencySamples == null ? '' : ` (${formatLatencySamples(lockedLatencySamples)})`
        runtime.latencyAlignment = {
          mode: 'auto',
          status: 'auto_skipped',
          delaySamples: lockedLatencySamples,
          inputVersion: null,
          message: `Selected preset locks delay in its expert data config${lockedDelaySuffix}.`
        }
        this.appendUserMessage(runtime, `Skipping auto latency alignment because the selected preset locks delay in its expert data config${lockedDelaySuffix}.`, { persistToTerminalLog: true })
      }

      this.appendUserMessage(runtime, 'Generating NAM training configuration files...', { persistToTerminalLog: true })
      const configPaths = buildJobConfigs(jobSpecForConfig, workspaceDir, preset)
      runtime.generatedConfigPaths = configPaths
      await this.prepareLearningConfigForRuntime(
        configPaths,
        runtime,
        runSettings,
        preparationAbortController.signal
      )

      preparationAbortController.signal.throwIfAborted()
      delete runtime.localPreflight
      this.appendUserMessage(runtime, 'Starting NAM training...', { persistToTerminalLog: true })
      this.appendUserMessage(runtime, `Training output root: ${jobSpec.outputRootDir}`, { persistToTerminalLog: true })
      this.emitJobUpdate(runtime)

      await runTrainingProcess(configPaths)
      await this.completeRunAfterTraining(runtime, runSettings)
      return 'completed'
    } catch (error) {
      // Removed from the queue while its NAM version was being read: it is a draft again,
      // so leave it untouched and let the queue move on to the next job.
      if (!this.queue.includes(runtime)) {
        return 'completed'
      }

      if (this.redirectLocal && !this.shuttingDown && !runtime.stopMode) {
        runtime.startedAt = undefined
        runtime.status = 'queued'
        runtime.generatedConfigPaths = undefined
        this.discardUnusedColabWorkspace(runtime)
        return 'completed'
      }
      delete runtime.localPreflight
      if (isA2DiagnosticsPendingError(error)) {
        this.blockRuntimeForPendingA2Diagnostics(runtime, error.message)
        this.emitJobUpdate(runtime)
        return 'blocked'
      }

      const wasCanceled = preparationAbortController.signal.aborted || isAbortError(error) || runtime.stopMode !== null
      runtime.status = wasCanceled ? 'canceled' : 'failed'
      runtime.errorCategory = wasCanceled ? 'stopped_by_user' : runtime.errorCategory ?? 'unknown_error'
      runtime.finishedAt = new Date().toISOString()
      this.appendUserMessage(
        runtime,
        wasCanceled ? 'Training preparation was canceled.' : `Training setup failed: ${String(error)}`
      )
      this.emitJobUpdate(runtime)
      return 'completed'
    } finally {
      this.activeController = null
      if (this.activePreparationAbortController === preparationAbortController) {
        this.activePreparationAbortController = null
      }
      this.artifactBaselines.delete(runtime.jobId)
      this.clearScheduledProgressUpdate(runtime.jobId)
      this.stopOutputPolling()
      this.syncPublishedTerminalLog(runtime)
    }
  }

  /** What the trainer's exit means for the run. The same rules apply to a local process and a Colab run. */
  private settleTrainerExit(runtime: JobRuntimeState, code: number | null): void {
    runtime.exitCode = code
    runtime.finishedAt = new Date().toISOString()
    runtime.pid = null

    if (runtime.stopMode) {
      runtime.status = 'canceled'
      runtime.errorCategory = runtime.stopMode === 'force' ? 'force_stopped' : 'stopped_by_user'
      this.appendUserMessage(
        runtime,
        runtime.stopMode === 'force'
          ? 'Training was force-stopped immediately.'
          : 'Training was stopped by user request.'
      )
    } else if (code === 0) {
      runtime.status = 'finalizing'
      runtime.finishedAt = undefined
      this.appendUserMessage(runtime, 'Training finished. Validating and finalizing the model...')
    } else {
      const terminalTail = runtime.terminalLogPath ? readTerminalTail(runtime.terminalLogPath, 8) : ''
      runtime.status = 'failed'
      runtime.errorCategory = 'training_failed'
      this.appendUserMessage(
        runtime,
        terminalTail
          ? `Training exited with code ${String(code)}. Recent terminal output:\n${terminalTail}`
          : `Training exited with code ${String(code)}. No terminal output was captured.`
      )
    }
  }

  private async finalizeSuccessfulRun(runtime: JobRuntimeState): Promise<void> {
    try {
      this.refreshTrainingArtifacts(runtime)
      this.renameExportedModel(runtime)
      this.injectMetadataIntoExportedModel(runtime)
      const originalModelPath = runtime.publishedModelPath ?? runtime.checkpointSummary?.modelFilePath
      this.copyPublishedModelToOutputAudioFolder(runtime)
      this.refreshTrainingArtifacts(runtime)
      // Reports describe completed training, and their rendering time is not training time.
      runtime.finishedAt = new Date().toISOString()
      const evidencePath = runtime.workspaceDirectory ? join(runtime.workspaceDirectory, 'final-report-evidence.json') : null
      if (evidencePath && existsSync(evidencePath)) {
        try { runtime.finalReportEvidence = normalizeTrainingExportEvidence(JSON.parse(readFileSync(evidencePath, 'utf8'))) }
        catch (error) { log.warn('Could not read final report evidence:', error) }
      }
      const paths = [originalModelPath, runtime.publishedModelPath].filter((path): path is string => typeof path === 'string' && existsSync(path))
      const reportData = buildTrainingReportData({ ...runtime, status: 'succeeded' }, { appVersion: app.getVersion(), modelPath: paths[0] ?? null, evidence: runtime.finalReportEvidence })
      await this.saveAutomaticReports(runtime, paths, reportData)
      this.syncPublishedTerminalLog(runtime)
    } catch (error) {
      log.warn('Failed to refresh final training artifacts:', error)
      this.appendCompletionWarning(runtime, `Final artifact processing failed: ${String(error)}`)
    }
  }

  /** After the trainer has exited: publish a finished model, or leave the run as it ended. */
  private async completeRunAfterTraining(runtime: JobRuntimeState, runSettings: AppSettings): Promise<void> {
    if (runtime.status !== 'finalizing') {
      this.refreshTrainingArtifacts(runtime)
      this.syncPublishedTerminalLog(runtime)
      return
    }
    this.refreshTrainingArtifacts(runtime)
    if (!getRuntimeModelFilePath(runtime)) {
      runtime.status = 'failed'
      runtime.finishedAt = new Date().toISOString()
      runtime.errorCategory = 'missing_model_artifact'
      this.appendUserMessage(
        runtime,
        'Training exited successfully, but NAM did not produce a final model file. The run has been marked failed so a checkpoint is not published as a completed model.'
      )
      this.emitJobUpdate(runtime)
      return
    }
    await this.finalizeSuccessfulRun(runtime)
    runtime.status = 'succeeded'
    runtime.finishedAt ??= new Date().toISOString()
    this.appendUserMessage(runtime, getSuccessfulCompletionMessage(runtime))
    this.emitJobUpdate(runtime)
    if (runSettings.autoOpenResultsFolder && runtime.resolvedRunDirectory) {
      void shell.openPath(runtime.resolvedRunDirectory).catch((error: unknown) => log.warn('Could not open results:', error))
    }
  }

  // ---------------------------------------------------------------------------------------
  // Colab lane
  // ---------------------------------------------------------------------------------------

  /**
   * Readies the job's record for a Colab attempt. The job stays 'queued' until Colab hands
   * over a runtime, so a job that waits for a GPU reads as waiting, not as training.
   * A run interrupted by an app restart keeps its workspace, log and clock so the service
   * can pick it up where it was.
   */
  private prepareColabRun(jobSpec: JobSpec, runtime: JobRuntimeState, runSettings: AppSettings): void {
    const previousWorkspace = runtime.workspaceDirectory
    const resumable = runtime.colab?.resumePending === true
      && typeof previousWorkspace === 'string' && existsSync(previousWorkspace)
      && typeof runtime.terminalLogPath === 'string'
      && typeof runtime.outputRootDir === 'string' && runtime.outputRootDir !== jobSpec.outputRootDir
    runtime.trainingTarget = 'colab'
    runtime.finishedAt = undefined
    runtime.exitCode = undefined
    runtime.stopRequestedAt = undefined
    runtime.stopMode = null
    runtime.trainingControlReady = false
    runtime.modelExportPending = false
    this.artifactBaselines.delete(runtime.jobId)

    if (resumable && previousWorkspace) {
      runtime.errorCategory = COLAB_RESUME_CATEGORY
      runtime.colab = { ...createColabState(runtime.colab), waitingForGpu: true, resumePending: true }
      runtime.logSummary = { ...runtime.logSummary, latestStructuredLine: 'Reconnecting to Colab' }
      return
    }

    const workspaceDir = join(resolveWorkspaceRoot(runSettings), uuidv4())
    const terminalPath = join(workspaceDir, 'terminal.log')
    mkdirSync(workspaceDir, { recursive: true })
    runtime.startedAt = undefined
    runtime.errorCategory = COLAB_WAITING_CATEGORY
    runtime.completionWarnings = []
    runtime.currentEpoch = 0
    runtime.workspaceDirectory = workspaceDir
    runtime.resolvedRunDirectory = null
    // Each Colab run gets its own folder in the job's output folder. A local job training at
    // the same time into the same output folder can then never mistake it for its own.
    runtime.outputRootDir = buildUniqueSiblingPath(join(jobSpec.outputRootDir, buildColabRunFolderName(new Date())))
    // Created now so that two runs started in the same second cannot share a folder.
    mkdirSync(runtime.outputRootDir, { recursive: true })
    runtime.generatedConfigPaths = undefined
    runtime.terminalLogPath = terminalPath
    runtime.publishedTerminalLogPath = null
    runtime.publishedModelPath = null
    runtime.logSummary = { latestTerminalLine: null, latestStructuredLine: 'Asking Colab for a GPU' }
    runtime.terminalProgress = {
      currentEpoch: 0,
      totalEpochs: runtime.plannedEpochs ?? null,
      currentBatch: null,
      totalBatches: null,
      elapsed: null,
      rate: null,
      percent: 0
    }
    runtime.deviceSummary = undefined
    runtime.latencyAlignment = createInitialLatencyAlignment(jobSpec, runtime.frozenPreset)
    runtime.checkpointSummary = undefined
    runtime.esrHistory = []
    runtime.convergence = undefined
    runtime.modelExports = []
    runtime.trainingReports = []
    runtime.finalReportEvidence = undefined
    runtime.finishedEarly = false
    // The old workspace may have vanished. An interrupted run is still pinned.
    runtime.colab = { ...createColabState(runtime.colab), waitingForGpu: true, resumePending: runtime.colab?.resumePending }
    writeFileSync(terminalPath, '', 'utf-8')
    if (runtime.latencyAlignment.mode === 'manual') {
      this.appendUserMessage(runtime, `Using manual latency delay: ${formatLatencySamples(runtime.latencyAlignment.delaySamples ?? 0)}.`, { persistToTerminalLog: true })
    } else if (runtime.latencyAlignment.status === 'auto_skipped') {
      this.appendUserMessage(runtime, 'Skipping auto latency alignment because the selected preset locks delay in its expert data config.', { persistToTerminalLog: true })
    }
  }

  /** Drop everything after the checkpoint that the replacement trainer restores. */
  private resetColabRunProgress(runtime: JobRuntimeState, restartClock: boolean, keptEpochs: number = 0): void {
    runtime.esrHistory = (runtime.esrHistory ?? []).filter(({ epoch }: { epoch: number }): boolean => epoch <= keptEpochs)
    runtime.currentEpoch = keptEpochs
    runtime.convergence = undefined
    runtime.checkpointSummary = undefined
    runtime.finishedEarly = false
    runtime.terminalProgress = {
      currentEpoch: keptEpochs,
      totalEpochs: runtime.plannedEpochs ?? null,
      currentBatch: null,
      totalBatches: null,
      elapsed: null,
      rate: null,
      percent: 0
    }
    if (restartClock) runtime.startedAt = new Date().toISOString()
    if (runtime.workspaceDirectory) {
      try {
        rmSync(join(runtime.workspaceDirectory, 'training-controls', 'convergence.json'), { force: true })
      } catch (error) {
        log.warn('Could not clear the earlier convergence status:', error)
      }
      const attempt = this.colabAttempts.get(runtime)
      if (attempt) delete attempt.reader
    }
  }

  /** A new trainer process must say it is ready again before live export is offered. */
  private clearColabTrainerReady(runtime: JobRuntimeState): void {
    runtime.trainingControlReady = false
    if (!runtime.workspaceDirectory) return
    try {
      rmSync(join(runtime.workspaceDirectory, 'training-controls', 'ready.json'), { force: true })
    } catch (error) {
      log.warn('Could not clear the earlier trainer-ready marker:', error)
    }
  }

  private applyColabLatencyAnalysis(runtime: JobRuntimeState, analysis: ColabLatencyAnalysis): void {
    if (!analysis.ok || analysis.recommendedLatency == null) {
      const failureReason = analysis.errorMessage ?? 'NAM could not calculate a recommended delay. Switch latency to Manual and enter a value, or use a recognized NAM standard input file.'
      runtime.latencyAlignment = { mode: 'auto', status: 'auto_failed', delaySamples: null, inputVersion: analysis.inputVersion, message: failureReason }
      this.appendUserMessage(runtime, `Auto latency alignment failed: ${failureReason}`, { persistToTerminalLog: true })
      return
    }
    const samples = Math.round(analysis.recommendedLatency)
    const message = `Auto-aligned latency${formatLatencyAnalysisVersion(analysis.inputVersion)}: ${formatLatencySamples(samples)}.`
    runtime.latencyAlignment = { mode: 'auto', status: 'auto_applied', delaySamples: samples, inputVersion: analysis.inputVersion, message }
    this.appendUserMessage(runtime, message, { persistToTerminalLog: true })
    if (analysis.warnings?.matchesLookahead) {
      this.appendUserMessage(runtime, 'Latency warning: the detected delay matched NAM analyzer lookahead, which can indicate unusual capture data.', { persistToTerminalLog: true })
    }
    if (analysis.warnings?.disagreementTooHigh) {
      this.appendUserMessage(runtime, 'Latency warning: detected responses disagreed more than expected. If the model sounds wrong, try measuring latency manually.', { persistToTerminalLog: true })
    }
  }

  /** Copies what the Colab session reports about this job onto the job. Returns true when the job left the waiting state. */
  private applyColabSessionStatus(runtime: JobRuntimeState, status: ColabSessionStatus): boolean {
    if (status.sessions) {
      const own = status.sessions.find(entry => entry.jobId === runtime.jobId)
      return own ? this.applyColabSessionStatus(runtime, own) : false
    }
    if (status.jobId !== runtime.jobId) return false
    const colab = runtime.colab ?? createColabState()
    runtime.colab = colab
    let activated = false
    if (runtime.status === 'queued' && isColabAssignedPhase(status.phase)) {
      this.activateColabRun(runtime)
      activated = true
    }
    const changed = applyColabStatus(colab, status, runtime.status === 'queued')
    if (runtime.status === 'queued') {
      runtime.errorCategory = colab.resumePending ? COLAB_RESUME_CATEGORY : COLAB_WAITING_CATEGORY
    }
    // While the trainer runs, its own progress line is the better headline.
    if (status.message && status.phase !== 'training' && (changed || activated)) {
      runtime.logSummary = { ...runtime.logSummary, latestStructuredLine: status.message }
    }
    if (activated) this.emitProcessJobUpdate(runtime)
    else if (changed) this.emitRoutineJobUpdate(runtime)
    return activated
  }

  /** Colab has handed over a runtime: the job leaves the queue's waiting state and its clock starts. */
  private activateColabRun(runtime: JobRuntimeState): void {
    if (runtime.status !== 'queued') return
    runtime.status = 'preparing'
    runtime.startedAt ??= new Date().toISOString()
    runtime.errorCategory = null
    if (runtime.colab) {
      runtime.colab.waitingForGpu = false
      runtime.colab.nextRetryAt = null
    }
    // Verifying a saved session can still find that Google reclaimed the GPU.
    if (!runtime.colab?.resumePending) this.clearRestartPauseIfNothingWaits()
  }

  /** Keeps a record of the configuration the run used, as a local run's workspace does. */
  private ensureColabConfigRecord(runtime: JobRuntimeState, jobSpec: JobSpec, preset: TrainingPresetFile): void {
    const workspaceDir = runtime.workspaceDirectory
    if (!workspaceDir) return
    try {
      const paths = {
        dataConfig: join(workspaceDir, 'data.json'),
        modelConfig: join(workspaceDir, 'model.json'),
        learningConfig: join(workspaceDir, 'learning.json')
      }
      if (!existsSync(paths.dataConfig)) {
        const delaySamples = runtime.latencyAlignment?.delaySamples
        const recordedJob: JobSpec = typeof delaySamples === 'number'
          ? { ...jobSpec, trainingOverrides: { ...jobSpec.trainingOverrides, latencySamples: delaySamples } }
          : jobSpec
        buildJobConfigs(recordedJob, workspaceDir, preset)
      }
      runtime.generatedConfigPaths = paths
    } catch (error) {
      log.warn('Could not record the Colab run configuration:', error)
    }
  }

  /** Removes a Colab run's output folder when nothing was ever written to it. */
  private removeEmptyColabRunFolder(runtime: JobRuntimeState): void {
    const folder = runtime.outputRootDir
    if (!folder || folder === runtime.frozenJob.outputRootDir || !existsSync(folder)) return
    try {
      if (readdirSync(folder).length > 0) return
      rmdirSync(folder)
      runtime.outputRootDir = runtime.frozenJob.outputRootDir
    } catch (error) {
      log.warn('Could not remove the empty Colab run folder:', error)
    }
  }

  /** A waiting attempt that never got a runtime leaves nothing worth keeping on disk. */
  private discardUnusedColabWorkspace(runtime: JobRuntimeState): void {
    if (runtime.startedAt) return
    this.removeEmptyColabRunFolder(runtime)
    if (!runtime.workspaceDirectory) return
    try {
      rmSync(runtime.workspaceDirectory, { recursive: true, force: true })
    } catch (error) {
      log.warn('Could not remove the unused Colab workspace:', error)
    }
    runtime.workspaceDirectory = null
    runtime.terminalLogPath = null
  }

  private finishColabRun(runtime: JobRuntimeState, status: 'failed' | 'canceled', errorCategory: string, message: string): void {
    runtime.status = status
    runtime.finishedAt = new Date().toISOString()
    runtime.startedAt ??= runtime.finishedAt
    runtime.pid = null
    runtime.errorCategory = errorCategory
    if (runtime.colab) {
      runtime.colab.waitingForGpu = false
      runtime.colab.nextRetryAt = null
      delete runtime.colab.resumePending
    }
    this.appendUserMessage(runtime, message)
    try {
      this.appendTerminalAnnotation(runtime, message)
      this.refreshTrainingArtifacts(runtime)
    } catch (error) {
      log.warn('Could not record the end of the Colab run:', error)
    }
    this.removeEmptyColabRunFolder(runtime)
    this.syncPublishedTerminalLog(runtime)
    this.emitJobUpdate(runtime)
  }

  /**
   * Colab cannot train this job. With the fallback allowed and a working local NAM
   * environment, the job goes back to the queue as a local job and its record says so;
   * otherwise it fails with the reason.
   */
  private async leaveColab(
    runtime: JobRuntimeState,
    runSettings: AppSettings,
    options: { reason: string; allowLocal: boolean; errorCategory: string }
  ): Promise<void> {
    const reason = /[.!?]$/.test(options.reason.trim()) ? options.reason.trim() : `${options.reason.trim()}.`
    let message = reason
    if (options.allowLocal) {
      let localNamVersion: string | null = null
      try {
        localNamVersion = await this.resolveInstalledNamVersion(runSettings, true)
      } catch (error) {
        log.warn('Could not check the local NAM environment for the Colab fallback:', error)
      }
      const attempt = this.colabAttempts.get(runtime)
      if (this.shuttingDown || !this.queue.includes(runtime) || attempt?.abandoned || attempt?.rerouting) return
      if (attempt?.localReady?.signal.aborted && getColabSettings().trainingLocation === 'colab') {
        this.redirectColab(attempt)
        return
      }
      if (localNamVersion) {
        this.discardUnusedColabWorkspace(runtime)
        runtime.status = 'queued'
        runtime.trainingTarget = 'local'
        delete runtime.uploadSignedInAt
        delete runtime.remoteAccount
        runtime.errorCategory = null
        runtime.startedAt = undefined
        runtime.finishedAt = undefined
        runtime.outputRootDir = runtime.frozenJob.outputRootDir
        runtime.colab = { ...createColabState(runtime.colab), message: reason, fallback: { at: new Date().toISOString(), reason } }
        runtime.logSummary = { latestTerminalLine: null, latestStructuredLine: 'Waiting in queue to train on this computer' }
        this.appendUserMessage(runtime, `${reason} This job will train on this computer instead.`)
        this.emitJobUpdate(runtime)
        log.info('Colab job fell back to local training:', runtime.jobId)
        return
      }
      message = `${reason} It cannot train on this computer either: NAM-BOT could not find NAM in the configured environment. Run Diagnostics, or raise the Colab wait limit in Settings.`
    }
    this.finishColabRun(runtime, 'failed', options.errorCategory, message)
  }

  private async runColabJob(jobSpec: JobSpec, runtime: JobRuntimeState): Promise<void> {
    const runSettings = this.settings ? { ...this.settings } : null
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => { release = resolve })
    const attempt: ColabAttempt = { runtime, cancel: new AbortController(), abandoned: false, release: () => release(), released }
    this.colabAttempts.set(runtime, attempt)
    let unsubscribeStatus: () => void = () => undefined

    try {
      if (!runSettings) {
        throw new Error('Cannot start training because settings are not loaded.')
      }
      const preset = runtime.frozenPreset ?? getTrainingPresetById(jobSpec.presetId)
      runtime.frozenPreset = preset
      const service: ColabTrainingService | null = getColabService()
      if (!service) throw new Error('Colab is unavailable.')
      const auth = service.getAuthState()
      if (auth.status === 'signed-in' && (!runtime.colab?.resumePending || this.hasUploadConsent(runtime.uploadSignedInAt))) {
        runtime.remoteAccount = accountFingerprint(auth.account.email) ?? undefined
      }
      if (canRouteTraining(runtime)) {
        attempt.localReady = new AbortController()
      }
      this.prepareColabRun(jobSpec, runtime, runSettings)
      const workspaceDir = runtime.workspaceDirectory
      const colabRunRoot = runtime.outputRootDir
      if (!workspaceDir || !colabRunRoot) {
        throw new Error('The Colab run has no workspace.')
      }
      attempt.reader = new EsrHistoryReader(join(workspaceDir, TRAINING_METRICS_FILENAME))
      this.emitJobUpdate(runtime)

      const transcript: TranscriptAccumulator = { currentLine: '' }
      const acceptsEvents = (): boolean => this.colabAttempts.get(runtime) === attempt && !attempt.abandoned && !attempt.rerouting && !this.shuttingDown
        && (runtime.status === 'queued' || runtime.status === 'preparing' || runtime.status === 'running' || runtime.status === 'stopping')
      // The service's callbacks must never throw back into it.
      const handle = (label: string, action: () => void): void => {
        if (!acceptsEvents()) return
        try {
          action()
        } catch (error) {
          log.error(`Could not handle the Colab job event "${label}":`, error)
        }
      }
      const activate = (): void => {
        if (runtime.status !== 'queued') return
        this.activateColabRun(runtime)
        this.emitProcessJobUpdate(runtime)
      }

      const handlers: ColabJobHandlers = {
        onTerminalData: (chunk) => handle('terminal output', () => {
          activate()
          const lines = this.processTerminalChunk(runtime, transcript, chunk, false)
          let changed = false
          for (const line of lines) {
            changed = this.updateLatestLogLine(runtime, line) || changed
          }
          if (changed) this.scheduleProgressUpdate(runtime)
        }),
        onLog: (message) => handle('log', () => {
          this.appendUserMessage(runtime, message, { persistToTerminalLog: true })
          this.scheduleProgressUpdate(runtime)
        }),
        onLatencyAnalysis: (analysis) => handle('latency analysis', () => {
          activate()
          this.applyColabLatencyAnalysis(runtime, analysis)
          this.emitProcessJobUpdate(runtime)
        }),
        onStarted: (info) => handle('trainer started', () => {
          const colab = runtime.colab ?? createColabState()
          runtime.colab = colab
          const startedOverAfterRestart = colab.resumePending === true && !info.resumed
          this.activateColabRun(runtime)
          delete colab.resumePending
          this.clearRestartPauseIfNothingWaits()
          colab.gpu = info.runtime.gpu
          if (startedOverAfterRestart) {
            this.resetColabRunProgress(runtime, true)
            this.clearColabTrainerReady(runtime)
          }
          runtime.deviceSummary = {
            ...buildDeviceSummary(null, 'gpu'),
            ...runtime.deviceSummary,
            acceleratorRequested: 'gpu',
            deviceName: runtime.deviceSummary?.deviceName ?? `${info.runtime.gpu} (Google Colab)`
          }
          if (runtime.status === 'preparing') runtime.status = 'running'
          this.appendUserMessage(
            runtime,
            info.resumed
              ? 'Reconnected to the training run on Colab.'
              : startedOverAfterRestart
                ? 'Colab had released the earlier runtime, so training started over on a new one.'
                : `Training started on a Colab ${info.runtime.gpu} GPU.`,
            { persistToTerminalLog: true }
          )
          // The engine has now rewritten the history file to match the restored checkpoint.
          attempt.reader ??= new EsrHistoryReader(join(workspaceDir, TRAINING_METRICS_FILENAME))
          this.startColabOutputPolling(runtime)
          this.emitProcessJobUpdate(runtime)
        }),
        onEpochProgress: (epoch) => handle('epoch progress', () => {
          if (epoch > (runtime.currentEpoch ?? 0)) {
            runtime.currentEpoch = runtime.plannedEpochs == null ? epoch : Math.min(runtime.plannedEpochs, epoch)
            this.scheduleProgressUpdate(runtime)
          }
        }),
        onRestarted: (restart) => handle('restarted', () => {
          if (runtime.colab) runtime.colab.restartCount = restart.restartCount
          this.appendUserMessage(runtime, restart.message, { persistToTerminalLog: true })
          this.clearColabTrainerReady(runtime)
          this.stopColabOutputPolling(runtime)
          this.resetColabRunProgress(runtime, false, restart.resumedFromEpoch)
          this.emitProcessJobUpdate(runtime)
        })
      }

      unsubscribeStatus = service.onStatus((status) => handle('status', () => {
        this.applyColabSessionStatus(runtime, status)
      }))
      handle('status', () => { this.applyColabSessionStatus(runtime, service.getStatus()) })

      const request: ColabJobRequest = {
        jobId: runtime.jobId,
        cancelSignal: attempt.cancel.signal,
        localReady: attempt.localReady?.signal,
        uploadSignedInAt: runtime.uploadSignedInAt,
        resumePending: runtime.colab?.resumePending,
        reattachOnly: Boolean(runtime.colab?.resumePending && this.controlState.pauseReason),
        mayUseLocalLane: () => getColabSettings().trainingLocation === 'both' &&
          canRouteTraining(runtime) && this.canTrainBothLocally(runtime),
        job: jobSpec,
        preset,
        workspaceDir,
        outputRootDir: colabRunRoot,
        noPlots: true,
        analyzeLatencyRemotely: jobSpec.trainingOverrides.latencyMode === 'auto' && !preset.lockedJobFields.includes('latencySamples')
      }
      log.info('Handing job to Colab:', runtime.jobId)
      const settled: Promise<ColabJobResult | Error> = service.runJob(request, handlers).then(
        (result): ColabJobResult | Error => result,
        (error: unknown): Error => error instanceof Error ? error : new Error(String(error))
      )
      const outcome = await Promise.race([settled, attempt.released.then((): null => null)])
      if (outcome === null) {
        // A force stop or a job that left the queue does not wait for Colab's answer, but the
        // service gets a moment to let go of the job before the next one is handed over.
        await Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, COLAB_STOP_GRACE_MS))])
      }
      unsubscribeStatus()
      this.stopColabOutputPolling(runtime)

      if (this.shuttingDown) return
      if (canRouteTraining(runtime) && !attempt.abandoned && (isColabSigningOut() ||
        (service.getStatus().cleanupPending && attempt.localReady?.signal.aborted))) this.redirectColab(attempt)
      if (attempt.abandoned || attempt.rerouting) {
        this.discardUnusedColabWorkspace(runtime)
        return
      }
      // A force stop has already recorded how the run ended.
      if (outcome === null || FINISHED_JOB_STATUSES.includes(runtime.status)) return

      for (const line of this.processTerminalChunk(runtime, transcript, '', true)) {
        this.updateLatestLogLine(runtime, line)
      }
      this.refreshEsrHistory(runtime)
      const stopCategory = runtime.stopMode === 'force' ? 'force_stopped' : 'stopped_by_user'
      if (outcome instanceof Error) {
        if (runtime.stopMode) this.finishColabRun(runtime, 'canceled', stopCategory, 'Training on Colab was stopped by user request.')
        else this.finishColabRun(runtime, 'failed', COLAB_FAILED_CATEGORY, `Colab training could not run: ${outcome.message}`)
        return
      }

      if (runtime.colab) {
        runtime.colab.phase = null
        runtime.colab.message = outcome.message || null
        runtime.colab.guidance = toJobColabGuidance(outcome.guidance)
        runtime.colab.gpu = outcome.gpu ?? runtime.colab.gpu
        runtime.colab.reconnectCount = Math.max(runtime.colab.reconnectCount, outcome.reconnectCount)
        runtime.colab.restartCount = Math.max(runtime.colab.restartCount, outcome.restartCount)
      }
      log.info('Colab job result:', { jobId: runtime.jobId, outcome: outcome.outcome, exitCode: outcome.exitCode })

      if (outcome.outcome === 'deferred' && canRouteTraining(runtime)) {
        attempt.rerouting = true
        this.appendUserMessage(runtime, outcome.message)
        return
      }
      if (outcome.outcome === 'needs-approval' || outcome.outcome === 'needs-resume') {
        runtime.status = 'queued'
        runtime.errorCategory = COLAB_RESUME_CATEGORY
        runtime.colab = { ...createColabState(runtime.colab), resumePending: true }
        if (outcome.outcome === 'needs-approval') delete runtime.uploadSignedInAt
        if (outcome.guidance?.code === 'reauth-required') this.watchForColabReattach()
        runtime.logSummary = { ...runtime.logSummary, latestStructuredLine: outcome.message }
        this.appendUserMessage(runtime, outcome.message)
        this.emitJobUpdate(runtime)
        return
      }
      if (outcome.outcome === 'completed') {
        this.activateColabRun(runtime)
        if (runtime.colab) delete runtime.colab.resumePending
        this.ensureColabConfigRecord(runtime, jobSpec, preset)
        this.settleTrainerExit(runtime, outcome.exitCode)
        this.syncPublishedTerminalLog(runtime)
        this.emitProcessJobUpdate(runtime)
        await this.completeRunAfterTraining(runtime, runSettings)
        return
      }
      if (runtime.stopMode) {
        this.finishColabRun(runtime, 'canceled', stopCategory, 'Training on Colab was stopped by user request.')
        return
      }
      if (outcome.outcome === 'fallback-to-local') {
        if (canRouteTraining(runtime) && (service.getStatus().cleanupPending ||
          (attempt.localReady?.signal.aborted && getColabSettings().trainingLocation === 'colab'))) {
          this.redirectColab(attempt)
          return
        }
        const allowLocal = canRouteTraining(runtime) && !runtime.colab?.restartCount &&
          (getColabSettings().trainingLocation === 'colab' || this.canTrainBothLocally(runtime))
        await this.leaveColab(runtime, runSettings, { reason: outcome.message, allowLocal, errorCategory: COLAB_GPU_UNAVAILABLE_CATEGORY })
        return
      }
      if (outcome.outcome === 'canceled') {
        this.finishColabRun(runtime, 'canceled', COLAB_RELEASED_CATEGORY, `Training on Colab was stopped: ${outcome.message}`)
        return
      }
      const guidance = outcome.guidance ? ` ${outcome.guidance.title}: ${outcome.guidance.body}` : ''
      this.finishColabRun(runtime, 'failed', COLAB_FAILED_CATEGORY, `Colab training failed: ${outcome.message}${guidance}`)
    } catch (error) {
      if (this.shuttingDown || attempt.abandoned || attempt.rerouting) return
      log.error('Colab job setup failed:', error)
      if (runtime.stopMode) this.finishColabRun(runtime, 'canceled', 'stopped_by_user', 'Training preparation was canceled.')
      else this.finishColabRun(runtime, 'failed', 'unknown_error', `Training setup failed: ${String(error)}`)
    } finally {
      unsubscribeStatus()
      this.artifactBaselines.delete(runtime.jobId)
      this.clearScheduledProgressUpdate(runtime.jobId)
      this.stopColabOutputPolling(runtime)
      if (!this.shuttingDown) this.syncPublishedTerminalLog(runtime)
    }
  }

  /** Stops a Colab job in whatever phase it is. Nothing runs on this computer, so there is no process to confirm. */
  private stopColabJob(runtime: JobRuntimeState, mode: 'graceful' | 'force'): void {
    if (runtime.status === 'finalizing' || FINISHED_JOB_STATUSES.includes(runtime.status)) return
    const attempt = this.colabAttempts.get(runtime)
    runtime.status = 'stopping'
    runtime.stopRequestedAt = new Date().toISOString()
    runtime.stopMode = mode
    this.appendUserMessage(runtime, mode === 'force'
      ? 'Force stop requested. NAM-BOT is stopping the Colab run without waiting for Colab to confirm.'
      : 'Stop requested. NAM-BOT is stopping the training run on Colab.')
    this.emitJobUpdate(runtime)
    attempt?.cancel.abort()
    const service = getColabService()
    if (service) {
      void service.cancelJob(runtime.jobId).catch((error: unknown) => log.error(`Could not stop Colab job ${runtime.jobId}:`, error))
    }

    if (mode === 'force' || !service || !attempt) {
      this.stopColabOutputPolling(runtime)
      this.refreshEsrHistory(runtime)
      this.finishColabRun(runtime, 'canceled', mode === 'force' ? 'force_stopped' : 'stopped_by_user',
        mode === 'force' ? 'The Colab training run was force-stopped.' : 'Training on Colab was stopped by user request.')
      attempt?.release()
      return
    }

    // Watchdog: do not let a stop hang on Colab forever.
    setTimeout(() => {
      if (this.colabAttempts.get(runtime) === attempt && runtime.status === 'stopping' && runtime.stopMode === 'graceful') {
        log.warn(`Colab job ${runtime.jobId} is still stopping after ${COLAB_STOP_GRACE_MS / 1000}s. Ending the run without Colab's confirmation.`)
        this.stopColabJob(runtime, 'force')
      }
    }, COLAB_STOP_GRACE_MS)
  }

  async cancelJob(jobId: string): Promise<void> {
    const cloud = this.cloudJob(jobId)
    if (cloud) {
      this.stopColabJob(cloud, 'graceful')
      return
    }
    if (!this.currentJob || this.currentJob.jobId !== jobId || this.currentJob.status === 'finalizing') {
      return
    }

    this.currentJob.status = 'stopping'
    this.currentJob.stopRequestedAt = new Date().toISOString()
    this.currentJob.stopMode = 'graceful'
    this.appendUserMessage(this.currentJob, 'Stop requested. NAM-BOT is asking the trainer to stop cleanly.')
    this.emitJobUpdate(this.currentJob)
    if (this.activeController) {
      this.activeController.cancel()
    } else {
      this.activePreparationAbortController?.abort()
    }

    // Watchdog: escalate to force kill if the process doesn't exit within 15 seconds
    const watchdogJobId = jobId
    setTimeout(async () => {
      const job = this.queue.find((j) => j.jobId === watchdogJobId)
      if (job && job.status === 'stopping' && job.stopMode === 'graceful') {
        log.warn(`Watchdog: Job ${watchdogJobId} is still 'stopping' after 15s. Escalating to force stop.`)
        await this.forceStopJob(watchdogJobId)
      }
    }, 15000)
  }

  async forceStopJob(jobId: string): Promise<void> {
    const cloud = this.cloudJob(jobId)
    if (cloud) {
      this.stopColabJob(cloud, 'force')
      return
    }
    if (!this.currentJob || this.currentJob.jobId !== jobId || this.currentJob.status === 'finalizing') {
      return
    }

    this.currentJob.status = 'stopping'
    this.currentJob.stopRequestedAt = new Date().toISOString()
    this.currentJob.stopMode = 'force'
    this.appendUserMessage(this.currentJob, 'Force stop requested. NAM-BOT is killing the full training process tree.')
    this.emitJobUpdate(this.currentJob)
    let terminationConfirmed = true
    if (this.activeController) {
      try {
        terminationConfirmed = await this.activeController.forceKill()
      } catch (error) {
        terminationConfirmed = false
        log.error(`Force stop failed for job ${jobId}:`, error)
      }
    } else {
      this.activePreparationAbortController?.abort()
    }

    if (!this.currentJob || this.currentJob.jobId !== jobId || this.currentJob.status !== 'stopping') {
      return
    }

    if (!terminationConfirmed) {
      this.unconfirmedController = this.activeController
      try {
        this.setPauseReason('termination_unconfirmed')
      } catch (error) {
        log.error('Failed to persist the queue safety pause:', error)
        this.emit('queueControlUpdated', this.getControlState())
      }
    }

    this.currentJob.status = terminationConfirmed ? 'canceled' : 'failed'
    this.currentJob.finishedAt = new Date().toISOString()
    this.currentJob.pid = null
    this.currentJob.errorCategory = terminationConfirmed ? 'force_stopped' : 'force_stop_failed'
    this.appendUserMessage(
      this.currentJob,
      terminationConfirmed
        ? 'The training process tree was force-stopped.'
        : 'NAM-BOT could not confirm that the training process tree was terminated. Check Task Manager before starting another training job.'
    )
    this.activeController = null
    this.stopOutputPolling()
    this.refreshEsrHistory(this.currentJob)
    this.emitJobUpdate(this.currentJob)
  }

  async exportTrainingModel(jobId: string, destination: string, finishAfterExport = false): Promise<string> {
    const runtime = this.getCurrentJob(jobId)
    if (!runtime || runtime.jobId !== jobId || runtime.status !== 'running' || !runtime.workspaceDirectory) {
      throw new Error('This job is no longer training.')
    }
    if (runtime.modelExportPending) throw new Error('A model export is already in progress.')
    if (!runtime.trainingControlReady || !runtime.checkpointSummary?.bestCheckpointPath) {
      throw new Error('Wait for the first validated checkpoint. Live export requires a new training run.')
    }
    if (runtime.resolvedRunDirectory && resolve(destination).toLowerCase() === resolve(runtime.resolvedRunDirectory, 'model.nam').toLowerCase()) {
      throw new Error('Choose a different filename so the snapshot does not overwrite the trainer’s final model.')
    }
    const workspace = runtime.workspaceDirectory
    // A Colab run has no local process: its trainer answers through the mirrored control files.
    const isActive = (): boolean => ACTIVE_JOB_STATUSES.includes(runtime.status)
      && (this.colabAttempts.has(runtime) || (this.currentJob === runtime && runtime.pid != null))
    runtime.modelExportPending = true
    this.emitJobUpdate(runtime)
    try {
      const result = await requestTrainingControl(workspace, 'export', isActive)
      const model: unknown = JSON.parse(readFileSync(result.modelPath, 'utf8'))
      if (!isRecord(model) || typeof model.architecture !== 'string' || !Array.isArray(model.weights)) {
        throw new Error('The trainer did not produce a valid NAM model.')
      }
      model.metadata = buildUpdatedNamModelMetadata({
        currentMetadata: isRecord(model.metadata) ? model.metadata : {},
        metadataPatch: buildNamMetadataPatch(runtime.frozenJob.metadata),
        confirmedTrainingMetadata: { presetName: runtime.frozenPreset?.name.trim() || undefined },
        exportDate: buildNamExportDate(new Date())
      })
      atomicWriteFileSync(destination, JSON.stringify(model), { backup: false })
      runtime.modelExports = [...(runtime.modelExports ?? []), { path: destination, epoch: result.epoch, exportedAt: new Date().toISOString(), reportEvidence: result.reportEvidence }]
      this.appendUserMessage(runtime, `Best validated model exported during epoch ${result.epoch}: ${destination}`)
      const reportData = buildTrainingReportData(runtime, { appVersion: app.getVersion(), modelPath: destination,
        evidence: result.reportEvidence, snapshot: true })
      if ((runtime.frozenJob.saveTrainingImage || runtime.frozenJob.saveTrainingHtml) && !result.reportEvidence) {
        this.appendCompletionWarning(runtime, result.reportWarning ?? 'Snapshot saved, but export-time report statistics were unavailable.')
      }
      let finishError: Error | null = null
      if (finishAfterExport && runtime.status === 'running' && isActive()) {
        // Save the user's file first. A failed export never stops the training run.
        runtime.finishedEarly = true
        try {
          await requestTrainingControl(workspace, 'finish', isActive)
          if (runtime.status === 'running') {
            runtime.status = 'stopping'
            runtime.stopRequestedAt = new Date().toISOString()
            runtime.stopMode = null
            this.appendUserMessage(runtime, 'Model saved. Finishing training at a safe boundary...')
          }
        } catch (error) {
          runtime.finishedEarly = false
          finishError = new Error(`Model saved to ${destination}, but finishing the run failed: ${String(error)}`)
        }
      }
      await this.saveAutomaticReports(runtime, [destination], reportData)
      if (finishError) throw finishError
      return destination
    } catch (error) {
      log.error('Training model export failed:', error)
      throw error
    } finally {
      runtime.modelExportPending = false
      this.emitJobUpdate(runtime)
    }
  }

  retryJob(jobId: string, signedInAt?: string): JobRuntimeState | null {
    const index = this.queue.findIndex((jobRuntime) => jobRuntime.jobId === jobId)
    if (index < 0) {
      log.warn('Cannot retry unknown queue item:', jobId)
      return null
    }

    const runtime = this.queue[index]
    if (ACTIVE_JOB_STATUSES.includes(runtime.status)) {
      log.warn('Cannot retry active queue item:', jobId, runtime.status)
      return null
    }

    if (!FINISHED_JOB_STATUSES.includes(runtime.status)) {
      log.warn('Cannot retry queue item with status:', jobId, runtime.status)
      return null
    }

    const now = new Date().toISOString()
    const clonedJob = cloneJobSpec(runtime.frozenJob)
    clonedJob.id = uuidv4()
    clonedJob.createdAt = now
    clonedJob.updatedAt = now
    // addToQueue saves and broadcasts the new queue entry.
    const clonedRuntime = this.addToQueue(clonedJob, runtime.frozenPreset, signedInAt)
    log.info('Re-queued job for retry:', jobId)
    return clonedRuntime
  }

  clearFinished(): void {
    this.statistics.record(this.queue)
    this.queue = this.queue.filter((runtime) => !FINISHED_JOB_STATUSES.includes(runtime.status))
    this.emitQueueUpdate()
    log.info('Cleared finished jobs.')
  }

  reorderQueue(jobIds: string[]): void {
    const moveableJobs = this.queue.filter((j) => QUEUED_JOB_STATUSES.includes(j.status))
    const nonMoveableJobs = this.queue.filter((j) => !QUEUED_JOB_STATUSES.includes(j.status))

    // Create a map for quick lookup
    const moveableMap = new Map(moveableJobs.map(j => [j.jobId, j]))
    
    // Build the new moveable list based on the provided IDs
    const newMoveableOrder: JobRuntimeState[] = []
    for (const id of jobIds) {
      const job = moveableMap.get(id)
      if (job) {
        newMoveableOrder.push(job)
        moveableMap.delete(id)
      }
    }
    
    // Add any remaining moveable jobs that weren't in the provided list (sanity check)
    newMoveableOrder.push(...moveableMap.values())

    // Rebuild as active, queued in the new order, then finished. Entries in any other
    // status (only possible with unusual saved data) stay before the finished runs.
    const active = nonMoveableJobs.filter(j => ACTIVE_JOB_STATUSES.includes(j.status))
    const finished = nonMoveableJobs.filter(j => FINISHED_JOB_STATUSES.includes(j.status))
    const other = nonMoveableJobs.filter(j => !ACTIVE_JOB_STATUSES.includes(j.status) && !FINISHED_JOB_STATUSES.includes(j.status))

    this.queue = [...active, ...newMoveableOrder, ...other, ...finished]
    this.emitQueueUpdate()
    log.info('Queue reordered. New moveable count:', newMoveableOrder.length)
  }

  /**
   * App quit with a Colab job in the lane. The Colab service releases the runtime itself
   * unless "release on quit" is off and the trainer is running: only then does the run keep
   * going on Colab, and the record stays resumable for the next start. A job that was still
   * being prepared has nothing training yet, so its GPU is released like an idle one. Never throws.
   */
  private shutdownColabJob(runtime: JobRuntimeState, reason: string): void {
    this.stopColabOutputPolling(runtime)
    try {
      if (!ACTIVE_JOB_STATUSES.includes(runtime.status)) {
        // Still waiting for a GPU (or already finished): a waiting job waits again after the restart.
        if (runtime.status === 'queued') {
          if (!runtime.colab?.resumePending) this.colabAttempts.get(runtime)?.cancel.abort()
          this.recoverInterruptedColabJob(runtime)
        }
        return
      }
      const keepsTraining = !getColabSettings().releaseOnQuit && runtime.status === 'running'
      if (keepsTraining) {
        if (runtime.colab) runtime.colab.resumePending = true
        this.appendUserMessage(
          runtime,
          `NAM-BOT is closing (${reason}). Training continues on Colab for as long as Colab keeps the runtime; resume the queue after the next start to reconnect.`
        )
        return
      }
      this.appendUserMessage(
        runtime,
        `NAM-BOT is closing (${reason}), so the Colab runtime is being released and this training run was stopped.`
      )
      runtime.status = 'canceled'
      runtime.stopMode = 'force'
      runtime.finishedAt = new Date().toISOString()
      runtime.pid = null
    } catch (error) {
      log.error('Could not record the Colab job during shutdown:', error)
    }
  }

  shutdownSync(reason: string): void {
    this.shuttingDown = true
    this.unconfirmedController?.forceKillSync()
    this.unconfirmedController = null
    this.stopColabReattachWatch?.()
    this.stopLocationWatch?.()
    for (const runtime of this.colabAttempts.keys()) this.shutdownColabJob(runtime, reason)
    if (!this.currentJob) {
      if (this.colabAttempts.size) {
        this.clearAllScheduledProgressUpdates()
        try {
          this.saveQueue()
        } catch (error) {
          log.error('Could not persist the queue during shutdown:', error)
        }
      }
      return
    }

    this.appendUserMessage(
      this.currentJob,
      `NAM-BOT is closing (${reason}), so the training process is being force-stopped to avoid leaving it running in the background.`
    )
    this.currentJob.status = 'canceled'
    this.currentJob.stopMode = 'force'
    this.currentJob.finishedAt = new Date().toISOString()
    this.currentJob.pid = null
    this.stopOutputPolling()
    if (this.activeController) {
      this.activeController.forceKillSync()
    } else {
      this.activePreparationAbortController?.abort()
    }
    this.activeController = null
    this.activePreparationAbortController = null
    this.clearAllScheduledProgressUpdates()
    try {
      this.saveQueue()
    } catch (error) {
      // Shutdown runs from will-quit and the crash handler; it must not throw after the kill.
      log.error('Could not persist the queue during shutdown:', error)
    }
  }
}

let queueManagerInstance: QueueManager | null = null

export function getQueueManager(): QueueManager {
  if (!queueManagerInstance) {
    queueManagerInstance = new QueueManager()
  }
  return queueManagerInstance
}
