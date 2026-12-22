import {
  JobPackedSubmodelCheckpointSummary,
  JobRuntimeState,
  JobStatus,
  JobStopMode
} from '../../state/types'

import { CONVERGENCE_LABELS, convergenceCompletionLabel } from '../../../shared/convergence'
import type { JobTrainingTarget } from '../../../shared/training'

export function isUncappedConvergence(runtime: JobRuntimeState): boolean {
  const policy = runtime.convergence?.policy ?? runtime.frozenJob.stopping
  return policy?.mode === 'convergence' && policy.maxEpochs === null
}

export type ActiveRuntimeStatus = 'preparing' | 'running' | 'stopping' | 'finalizing'
export const ACTIVE_RUNTIME_STATUSES: ActiveRuntimeStatus[] = ['preparing', 'running', 'stopping', 'finalizing']
export const FORCE_STOP_DELAY_MS = 10_000

/** A queued Colab job that is waiting for a GPU or to reconnect. Neither is an error. */
export function getColabQueueState(runtime: JobRuntimeState): 'waiting' | 'resuming' | null {
  if (runtime.status !== 'queued') return null
  if (runtime.errorCategory === 'colab_resume_pending' || runtime.colab?.resumePending) return 'resuming'
  return runtime.errorCategory === 'colab_waiting_for_gpu' || runtime.colab?.waitingForGpu ? 'waiting' : null
}

/** Local and Colab runs have separate lanes: one of each can train at the same time. */
export function getRuntimeLane(runtime: JobRuntimeState): JobTrainingTarget {
  return runtime.trainingTarget ?? runtime.frozenJob.trainingTarget ?? 'local'
}

export type QueueDisplayState = 'Queued' | 'Running' | 'Successful' | 'Error'

export function filenameWithoutExt(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/')
  const base = parts[parts.length - 1]
  return base.replace(/\.[^.]+$/, '')
}

export function getBasename(filePath: string): string {
  if (!filePath) return ''
  const parts = filePath.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1]
}

export function getDirname(filePath: string): string {
  if (!filePath) return ''
  const normalized = filePath.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash === -1) return ''
  if (lastSlash === 0) return '/'
  return normalized.substring(0, lastSlash)
}

export function isActiveRuntime(status: JobStatus): status is ActiveRuntimeStatus {
  return ACTIVE_RUNTIME_STATUSES.includes(status as ActiveRuntimeStatus)
}

export function isQueuedRuntime(runtime: JobRuntimeState): boolean {
  return runtime.status === 'queued' || runtime.status === 'validating'
}

export function isFinishedTraining(runtime: JobRuntimeState): boolean {
  return runtime.status === 'succeeded' || runtime.status === 'failed' || runtime.status === 'canceled'
}

export function formatEsr(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return 'N/A'
  return value.toLocaleString('en-US', {
    notation: 'standard',
    useGrouping: false,
    ...(value !== 0 && Math.abs(value) < 0.001
      ? { maximumSignificantDigits: 3 }
      : { minimumFractionDigits: 4, maximumFractionDigits: 4 })
  })
}

export function canExportTrainingModel(runtime: JobRuntimeState): boolean {
  return runtime.status === 'running' && runtime.trainingControlReady === true
    && !runtime.modelExportPending && Boolean(runtime.checkpointSummary?.bestCheckpointPath)
}

function getSubmodelChannelCount(submodel: JobPackedSubmodelCheckpointSummary): number | null {
  const match = /^channels_(\d+)$/i.exec(submodel.submodelName ?? '')
  if (!match) {
    return null
  }
  const channelCount = Number(match[1])
  return Number.isFinite(channelCount) ? channelCount : null
}

function getA2PackedTierName(channelCount: number | null): string | null {
  if (channelCount == null || !Number.isFinite(channelCount)) {
    return null
  }
  if (channelCount <= 3) {
    return 'A2 Lite'
  }
  if (channelCount <= 8) {
    return 'A2 Full'
  }
  if (channelCount <= 12) {
    return 'A2 Heavy'
  }
  if (channelCount <= 16) {
    return 'A2 Ultra'
  }
  if (channelCount <= 20) {
    return 'A2 Mammoth'
  }
  if (channelCount <= 24) {
    return 'A2 Colossal'
  }
  if (channelCount <= 28) {
    return 'A2 Leviathan'
  }
  return null
}

export function getPrimaryPackedSubmodel(
  runtime: JobRuntimeState
): JobPackedSubmodelCheckpointSummary | null {
  const submodels = runtime.checkpointSummary?.packedSubmodels ?? []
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

export function getBestEsrLabel(runtime: JobRuntimeState): string {
  const primaryPackedSubmodel = getPrimaryPackedSubmodel(runtime)
  return primaryPackedSubmodel ? formatPackedSubmodelMetricLabel(primaryPackedSubmodel) : 'Best ESR'
}

export function formatPackedSubmodelMetricLabel(submodel: JobPackedSubmodelCheckpointSummary): string {
  const submodelName = submodel.submodelName?.trim()
  const tierName = getA2PackedTierName(getSubmodelChannelCount(submodel))
  if (tierName) {
    return `${tierName} ESR`
  }
  return submodelName ? `${submodelName} ESR` : `Submodel ${submodel.submodelIndex + 1} ESR`
}

export function cleanSingleLine(value: string | null | undefined): string {
  if (!value) return ''
  return (
    value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
      ?.replace(/\s+/g, ' ')
      ?? ''
  )
}

export function getLatestUserMessage(runtime: JobRuntimeState): string | null {
  for (let index = runtime.userMessages.length - 1; index >= 0; index -= 1) {
    const line = cleanSingleLine(runtime.userMessages[index])
    if (line) {
      return line
    }
  }
  return null
}

export function getLatestTerminalLine(runtime: JobRuntimeState): string | null {
  return cleanSingleLine(runtime.logSummary?.latestStructuredLine)
    || cleanSingleLine(runtime.logSummary?.latestTerminalLine)
    || null
}

export function getOutputPath(runtime: JobRuntimeState): string {
  return runtime.resolvedRunDirectory || runtime.outputRootDir || runtime.workspaceDirectory || ''
}

export function getDisplayState(runtime: JobRuntimeState): QueueDisplayState {
  switch (runtime.status) {
    case 'preparing':
    case 'running':
    case 'stopping':
    case 'finalizing':
      return 'Running'
    case 'succeeded':
      return 'Successful'
    case 'failed':
    case 'canceled':
      return 'Error'
    case 'queued':
    case 'validating':
    default:
      return 'Queued'
  }
}

export function getDetailedDeviceLabel(runtime: JobRuntimeState): string {
  const deviceSummary = runtime.deviceSummary
  if (getRuntimeLane(runtime) === 'colab' && !deviceSummary?.deviceName) {
    return runtime.colab?.gpu ? `Google Colab ${runtime.colab.gpu} GPU` : 'Google Colab GPU'
  }
  if (!deviceSummary) return 'Checking Python environment'
  if (deviceSummary.acceleratorUsed === 'gpu' && deviceSummary.deviceName) {
    return `GPU: ${deviceSummary.deviceName}`
  }
  if (deviceSummary.acceleratorUsed === 'gpu') {
    return 'GPU in use'
  }
  if (deviceSummary.acceleratorRequested === 'gpu' && !deviceSummary.cudaAvailable) {
    return `CPU only (${deviceSummary.torchVersion || 'PyTorch runtime'})`
  }
  if (deviceSummary.acceleratorRequested === 'mps') {
    return 'Apple Silicon acceleration requested'
  }
  if (deviceSummary.torchVersion) {
    return `CPU (${deviceSummary.torchVersion})`
  }
  return 'CPU'
}

export function getProgressPercent(runtime: JobRuntimeState): number | null {
  if (isUncappedConvergence(runtime)) return runtime.status === 'succeeded' ? 100 : null
  const policy = runtime.convergence?.policy ?? runtime.frozenJob.stopping
  if (policy?.mode === 'convergence' && policy.maxEpochs != null) {
    if (runtime.status === 'succeeded') return 100
    const progress = runtime.terminalProgress
    const epoch = progress?.currentEpoch ?? runtime.currentEpoch ?? 0
    const batchFraction = progress?.currentBatch && progress.totalBatches
      ? Math.min(1, Math.max(0, progress.currentBatch / progress.totalBatches)) : 0
    const completedEpochs = Math.max(runtime.convergence?.epoch ?? 0, Math.max(0, epoch - 1) + batchFraction)
    return Math.min(100, Math.max(0, completedEpochs / policy.maxEpochs * 100))
  }
  const batchPercent = runtime.terminalProgress?.percent
  if (typeof batchPercent === 'number' && Number.isFinite(batchPercent)) {
    return Math.min(100, Math.max(0, batchPercent))
  }
  if (runtime.status === 'succeeded') {
    return 100
  }
  if (runtime.currentEpoch && runtime.plannedEpochs && runtime.plannedEpochs > 0) {
    return Math.min(100, Math.max(0, ((runtime.currentEpoch - 1) / runtime.plannedEpochs) * 100))
  }
  return null
}

export function getProgressHeadline(runtime: JobRuntimeState): string {
  if (runtime.convergence?.completionReason === 'convergence' && isActiveRuntime(runtime.status)) return 'Convergence reached. Saving best validated model...'
  if (runtime.status === 'finalizing') return 'Finalizing model and metadata...'
  if (runtime.status === 'stopping') {
    return runtime.stopMode === 'force' ? 'Force stopping...' : 'Stopping...'
  }

  const progress = runtime.terminalProgress
  const policy = runtime.convergence?.policy ?? runtime.frozenJob.stopping
  if (policy?.mode === 'convergence') {
    const epoch = progress?.currentEpoch ?? runtime.currentEpoch
    const epochLabel = epoch ? `Epoch ${epoch}${policy.maxEpochs != null ? ` of ${policy.maxEpochs}` : ''}` : 'Preparing training'
    const modeLabel = `Auto convergence · ${CONVERGENCE_LABELS[policy.level]}`
    const batchLabel = progress?.currentBatch && progress.totalBatches ? ` · batch ${progress.currentBatch}/${progress.totalBatches}` : ''
    return `${epochLabel} (${modeLabel})${batchLabel}`
  }
  if (progress?.currentEpoch && progress?.totalEpochs && progress.currentBatch && progress.totalBatches) {
    return `Epoch ${progress.currentEpoch} of ${progress.totalEpochs} - batch ${progress.currentBatch}/${progress.totalBatches}`
  }
  if (progress?.currentEpoch && progress?.totalEpochs) {
    return `Epoch ${progress.currentEpoch} of ${progress.totalEpochs}`
  }
  if (progress?.currentBatch && progress.totalBatches) {
    return `Batch ${progress.currentBatch}/${progress.totalBatches}`
  }
  if (runtime.currentEpoch && runtime.plannedEpochs) {
    return `Epoch ${runtime.currentEpoch} of ${runtime.plannedEpochs}`
  }
  return getLatestTerminalLine(runtime) || getLatestUserMessage(runtime) || 'Waiting for live terminal output'
}

function formatDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(safeSeconds / 3600)
  const minutes = Math.floor((safeSeconds % 3600) / 60)
  const seconds = safeSeconds % 60

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }

  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function getElapsedRunSeconds(runtime: JobRuntimeState, nowMs: number): number | null {
  const startedAtMs = runtime.startedAt ? Date.parse(runtime.startedAt) : Number.NaN
  if (!Number.isFinite(startedAtMs)) {
    return null
  }

  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
}

export function getElapsedLabel(runtime: JobRuntimeState, nowMs: number): string | null {
  const elapsedRunSeconds = getElapsedRunSeconds(runtime, nowMs)
  if (elapsedRunSeconds != null) {
    return formatDuration(elapsedRunSeconds)
  }
  return runtime.terminalProgress?.elapsed || null
}

export function getTotalRuntimeLabel(runtime: JobRuntimeState): string | null {
  const startedAtMs = runtime.startedAt ? Date.parse(runtime.startedAt) : Number.NaN
  const finishedAtMs = runtime.finishedAt ? Date.parse(runtime.finishedAt) : Number.NaN
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs) || finishedAtMs < startedAtMs) {
    return null
  }

  const totalSeconds = Math.max(0, Math.floor((finishedAtMs - startedAtMs) / 1000))
  return formatDuration(totalSeconds)
}

export function getPlannedEpochsLabel(runtime: JobRuntimeState): string {
  const policy = runtime.convergence?.policy ?? runtime.frozenJob.stopping
  if (policy?.mode === 'convergence') return policy.maxEpochs == null ? 'Until convergence' : `Until convergence · cap ${policy.maxEpochs}`
  const plannedEpochs = runtime.plannedEpochs ?? runtime.frozenJob.trainingOverrides.epochs ?? null
  if (plannedEpochs == null || !Number.isFinite(plannedEpochs) || plannedEpochs <= 0) {
    return 'Unknown'
  }
  return String(plannedEpochs)
}

export function getStopModeLabel(runtime: JobRuntimeState): string {
  if (runtime.stopMode === 'force') {
    return 'Force'
  }
  if (runtime.stopMode === 'graceful') {
    return 'Graceful'
  }
  return 'Requested'
}

function abbreviate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }
  return `${value.slice(0, maxLength - 1)}...`
}

export function getFailureReason(runtime: JobRuntimeState): string {
  const userMessage = getLatestUserMessage(runtime)
  if (userMessage) {
    const compact = userMessage
      .replace(/Recent terminal output:.*/i, '')
      .replace(/Training process error:\s*/i, '')
      .trim()
    if (compact) {
      return abbreviate(compact, 88)
    }
  }

  if (runtime.exitCode != null) {
    return `Exit code ${runtime.exitCode}`
  }

  return 'Training error'
}

export interface CollapsedSummaryItem {
  label: string
  value: string
  tone?: 'default' | 'error'
}

export function getCollapsedSummaryItems(
  runtime: JobRuntimeState,
  presetName: string,
  nowMs: number
): CollapsedSummaryItem[] {
  const progressStat = getTrainingSecondaryStat(runtime)
  const bestEsr = runtime.checkpointSummary?.bestValidationEsr
  const totalRuntime = getTotalRuntimeLabel(runtime) || getElapsedLabel(runtime, nowMs)
  const elapsed = getElapsedLabel(runtime, nowMs)
  const epochs = getPlannedEpochsLabel(runtime)

  switch (runtime.status) {
    case 'queued':
      if (runtime.errorCategory === 'a2_diagnostics_pending') {
        return [
          { label: 'Blocked', value: 'Run Diagnostics', tone: 'error' },
          { label: 'Preset', value: presetName },
          { label: 'Epochs', value: epochs }
        ]
      }

      return [
        { label: 'Preset', value: presetName },
        { label: 'Epochs', value: epochs }
      ]
    case 'validating':
      return [
        { label: 'Preset', value: presetName },
        { label: 'Epochs', value: epochs }
      ]
    case 'preparing':
      return [
        { label: 'Preset', value: presetName },
        ...(getRuntimeLane(runtime) === 'colab' ? [] : [{ label: 'Device', value: getDetailedDeviceLabel(runtime) }]),
        { label: 'Epochs', value: epochs }
      ]
    case 'running':
      return [
        { label: progressStat.label, value: progressStat.value },
        { label: 'Elapsed', value: elapsed || 'Calculating...' }
      ]
    case 'stopping':
      return [
        { label: progressStat.label, value: progressStat.value },
        { label: 'Elapsed', value: elapsed || 'Calculating...' },
        { label: 'Stopped', value: getStopModeLabel(runtime) }
      ]
    case 'finalizing':
      return [{ label: 'Preset', value: presetName }, { label: 'Status', value: 'Finalizing artifacts' }]
    case 'succeeded':
      return [
        { label: 'Preset', value: presetName },
        { label: 'Total Runtime', value: totalRuntime || 'Not yet available' },
        { label: getBestEsrLabel(runtime), value: formatEsr(bestEsr) }
      ]
    case 'failed': {
      const items: CollapsedSummaryItem[] = []
      if (totalRuntime) {
        items.push({ label: 'Total Runtime', value: totalRuntime })
      }
      items.push({ label: 'Failure', value: getFailureReason(runtime), tone: 'error' })
      if (bestEsr != null) {
        items.push({ label: getBestEsrLabel(runtime), value: formatEsr(bestEsr) })
      }
      return items
    }
    case 'canceled': {
      const items: CollapsedSummaryItem[] = []
      if (totalRuntime) {
        items.push({ label: 'Total Runtime', value: totalRuntime })
      }
      items.push({ label: 'Stopped', value: getStopModeLabel(runtime) })
      if (bestEsr != null) {
        items.push({ label: getBestEsrLabel(runtime), value: formatEsr(bestEsr) })
      }
      return items
    }
    default:
      return []
  }
}

export function getStatusSentence(runtime: JobRuntimeState): string {
  if (runtime.convergence?.completionReason === 'convergence' && isActiveRuntime(runtime.status)) return 'Convergence reached. Saving best validated model...'
  if (runtime.finishedEarly && runtime.status === 'stopping') return 'Model saved. Finishing training...'
  if (runtime.status === 'queued') {
    if (runtime.errorCategory === 'a2_diagnostics_pending') {
      return 'Run Diagnostics to confirm NAM 0.13.0+ before this A2 job can start.'
    }
    const colabState = getColabQueueState(runtime)
    if (colabState === 'waiting') return 'Waiting for a Google GPU'
    if (colabState === 'resuming') return 'Waiting to reconnect to Google Colab'

    return 'Waiting in queue'
  }

  if (runtime.status === 'validating') {
    return 'Validating job before queue'
  }

  if (isActiveRuntime(runtime.status)) {
    return getProgressHeadline(runtime)
  }

  if (runtime.status === 'succeeded') {
    if (runtime.completionWarnings?.length) return 'Completed with warnings — review details'
    if (runtime.convergence?.completionReason === 'convergence' && runtime.convergence.epoch > 0) {
      return `Auto-stopped at epoch ${runtime.convergence.epoch} · ${CONVERGENCE_LABELS[runtime.convergence.policy.level]} · model saved`
    }
    if (runtime.convergence?.completionReason) return `${convergenceCompletionLabel(runtime.convergence)} · model saved`
    return runtime.finishedEarly ? 'Finished early · model saved' : 'Training complete'
  }

  if (runtime.status === 'canceled') {
    return 'Training stopped by user'
  }

  return getLatestUserMessage(runtime)
    || (runtime.exitCode != null ? `Training exited with code ${runtime.exitCode}.` : 'Training stopped with an error.')
}

export function getQueueSecondaryStat(runtime: JobRuntimeState, queue: JobRuntimeState[]): { label: string, value: string } {
  const queuedItems = queue.filter((entry) => isQueuedRuntime(entry))
  const position = queuedItems.findIndex((entry) => entry.jobId === runtime.jobId) + 1
  return {
    label: 'Queue position',
    value: position > 0 ? `${position} of ${queuedItems.length}` : 'Waiting'
  }
}

export function getTrainingSecondaryStat(runtime: JobRuntimeState): { label: string, value: string } {
  if (runtime.checkpointSummary?.bestValidationEsr != null) {
    return {
      label: getBestEsrLabel(runtime),
      value: formatEsr(runtime.checkpointSummary.bestValidationEsr)
    }
  }

  const percent = getProgressPercent(runtime)
  if (percent != null) {
    return {
      label: 'Progress',
      value: `${Math.round(percent)}%`
    }
  }

  if (runtime.exitCode != null) {
    return {
      label: 'Exit code',
      value: String(runtime.exitCode)
    }
  }

  return {
    label: 'Status',
    value: runtime.status === 'succeeded' ? 'Completed' : runtime.status === 'canceled' ? 'Stopped' : 'In progress'
  }
}

export interface StopActionState {
  label: string
  isForce: boolean
  disabled: boolean
}

export function getStopActionState(runtime: JobRuntimeState, nowMs: number): StopActionState | null {
  if (runtime.status === 'finalizing') return null
  if (!isActiveRuntime(runtime.status)) {
    return null
  }

  if (runtime.status === 'stopping') {
    if (runtime.stopMode === 'force') {
      return {
        label: 'Force Stopping...',
        isForce: true,
        disabled: true
      }
    }

    const requestedAtMs = runtime.stopRequestedAt ? Date.parse(runtime.stopRequestedAt) : Number.NaN
    const canForceStop = Number.isFinite(requestedAtMs) && nowMs - requestedAtMs >= FORCE_STOP_DELAY_MS
    if (canForceStop) {
      return {
        label: 'Force Stop',
        isForce: true,
        disabled: false
      }
    }

    return {
      label: 'Stopping...',
      isForce: false,
      disabled: true
    }
  }

  return {
    label: 'Stop',
    isForce: false,
    disabled: false
  }
}

export interface QueueDetailItem {
  label: string
  value: string
  wide?: boolean
}

export function getExpandedDetails(runtime: JobRuntimeState): QueueDetailItem[] {
  const packedSubmodels = runtime.checkpointSummary?.packedSubmodels ?? []
  const details: QueueDetailItem[] = [
    {
      label: 'Device',
      value: getDetailedDeviceLabel(runtime)
    },
    {
      label: 'Checkpoints',
      value: String(runtime.checkpointSummary?.checkpointCount ?? 0)
    },
    ...(packedSubmodels.length > 0 ? packedSubmodels.map((submodel) => ({
      label: formatPackedSubmodelMetricLabel(submodel),
      value: formatEsr(submodel.bestValidationEsr)
    })) : [{
      label: getBestEsrLabel(runtime),
      value: formatEsr(runtime.checkpointSummary?.bestValidationEsr)
    }]),
    {
      label: 'Workspace log',
      value: runtime.terminalLogPath || 'Not yet available',
      wide: true
    },
    {
      label: 'Output folder',
      value: getOutputPath(runtime) || 'Waiting for output folder',
      wide: true
    }
  ]

  if (runtime.publishedTerminalLogPath) {
    details.push({
      label: 'Saved run log',
      value: runtime.publishedTerminalLogPath,
      wide: true
    })
  }

  if (runtime.publishedModelPath) {
    details.push({
      label: 'Model file',
      value: runtime.publishedModelPath,
      wide: true
    })
  }

  const latestTerminalLine = getLatestTerminalLine(runtime)
  if (latestTerminalLine) {
    details.push({
      label: 'Latest terminal line',
      value: latestTerminalLine,
      wide: true
    })
  }

  return details
}

