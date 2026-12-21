import { app } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import log from 'electron-log/main'
import { buildBackendSettingsKey } from '../../shared/backend-settings'
import type {
  AcceleratorDiagnosticsStatus,
  AcceleratorDiagnosticsSummary,
  AppSettings,
  BackendCheckResult,
  BackendValidationSummary,
  NamVersionInfo,
  TrainingLaunchCheckResult,
  TrainingLaunchCheckStatus,
  TrainingLaunchDiagnosticsStatus,
  TrainingLaunchDiagnosticsSummary
} from '../types'
import { atomicWriteJsonSync, readJsonWithBackupSync } from './atomicFile'

/**
 * The last result of each diagnostic check. NAM-BOT shows these at launch instead of
 * starting the checks, so they are only kept for the backend and workspace they describe.
 */
export interface SavedDiagnostics {
  validation: BackendValidationSummary | null
  acceleratorDiagnostics: AcceleratorDiagnosticsSummary | null
  trainingLaunchDiagnostics: TrainingLaunchDiagnosticsSummary | null
  namVersionInfo: NamVersionInfo | null
}

export type SavedDiagnosticKey = keyof SavedDiagnostics

interface StoredDiagnostics extends SavedDiagnostics {
  appVersion: string
  targetKey: string
}

const diagnosticsPath = join(app.getPath('userData'), 'diagnostics-cache.json')

export function createEmptySavedDiagnostics(): SavedDiagnostics {
  return { validation: null, acceleratorDiagnostics: null, trainingLaunchDiagnostics: null, namVersionInfo: null }
}

/** The renderer clears all four results when either of these settings changes; match that. */
function buildTargetKey(settings: AppSettings): string {
  return JSON.stringify({ backend: buildBackendSettingsKey(settings), workspace: settings.defaultWorkspaceRoot })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString)
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && allowed.some((option) => option === value)
}

function hasNullable(record: Record<string, unknown>, keys: readonly string[], type: 'string' | 'boolean' | 'number'): boolean {
  return keys.every((key) => record[key] === null || typeof record[key] === type)
}

function isBackendCheckResult(value: unknown): value is BackendCheckResult {
  return isRecord(value) && typeof value.ok === 'boolean' && isString(value.code) && isString(value.title)
    && isString(value.message) && isOptionalString(value.detail) && isOptionalString(value.suggestion)
}

function isBackendValidationSummary(value: unknown): value is BackendValidationSummary {
  return isRecord(value) && isString(value.checkedAt) && typeof value.overallOk === 'boolean'
    && isOptionalString(value.settingsKey)
    && isBackendCheckResult(value.condaReachable) && isBackendCheckResult(value.environmentReachable)
    && isBackendCheckResult(value.pythonReachable) && isBackendCheckResult(value.namInstalled)
    && isBackendCheckResult(value.namFullAvailable)
}

const acceleratorStatuses: readonly AcceleratorDiagnosticsStatus[] = ['ready', 'advisory', 'cpu_only', 'not_visible', 'not_checked', 'error']

function isAcceleratorDiagnosticsSummary(value: unknown): value is AcceleratorDiagnosticsSummary {
  return isRecord(value) && isString(value.checkedAt) && isOneOf(value.status, acceleratorStatuses)
    && isString(value.issue) && isString(value.headline) && isString(value.detail)
    && isOptionalString(value.suggestion) && isStringArray(value.errors)
    && hasNullable(value, [
      'pythonVersion', 'pythonExecutable', 'pythonPlatform', 'torchVersion', 'torchCudaVersion', 'hipVersion',
      'namVersion', 'lightningPackage', 'lightningVersion', 'deviceName', 'hostNvidiaGpuName', 'hostDriverVersion'
    ], 'string')
    && hasNullable(value, [
      'torchImportOk', 'cudaAvailable', 'mpsAvailable', 'namImportOk', 'lightningImportOk',
      'lightningCudaAvailable', 'hostNvidiaSmiAvailable'
    ], 'boolean')
    && hasNullable(value, ['cudaDeviceCount'], 'number')
}

const trainingLaunchStatuses: readonly TrainingLaunchDiagnosticsStatus[] = ['ready', 'advisory', 'not_checked', 'error']
const trainingLaunchCheckStatuses: readonly TrainingLaunchCheckStatus[] = ['pass', 'warn', 'fail', 'skip']

function isTrainingLaunchCheckResult(value: unknown): value is TrainingLaunchCheckResult {
  return isRecord(value) && isOneOf(value.status, trainingLaunchCheckStatuses) && isString(value.code)
    && isString(value.title) && isString(value.message)
    && [value.detail, value.suggestion, value.command, value.outputTail].every(isOptionalString)
}

function isTrainingLaunchDiagnosticsSummary(value: unknown): value is TrainingLaunchDiagnosticsSummary {
  return isRecord(value) && isString(value.checkedAt) && isOneOf(value.status, trainingLaunchStatuses)
    && isString(value.issue) && isString(value.headline) && isString(value.detail)
    && isOptionalString(value.suggestion) && isString(value.processArch) && isStringArray(value.errors)
    && Array.isArray(value.checks) && value.checks.every(isTrainingLaunchCheckResult)
    && hasNullable(value, [
      'workspaceRoot', 'workspacePath', 'appExecutablePath', 'nodePtyHelperPath', 'nodePtyHelperMode', 'nodePtyHelperError'
    ], 'string')
    && hasNullable(value, ['nodePtyHelperExists', 'nodePtyHelperExecutable'], 'boolean')
}

const namVersionCheckStatuses: readonly NamVersionInfo['checkStatus'][] = ['ok', 'offline', 'rate_limited', 'error']

function isNamVersionInfo(value: unknown): value is NamVersionInfo {
  return isRecord(value) && isOneOf(value.checkStatus, namVersionCheckStatuses)
    && hasNullable(value, ['installedVersion', 'latestVersion', 'latestReleaseUrl', 'publishedAt'], 'string')
    && hasNullable(value, ['isUpToDate'], 'boolean')
    && isOptionalString(value.errorMessage) && isOptionalString(value.checkedAt)
}

/** A malformed entry (a hand-edited or damaged file) loads as "Not checked" instead of breaking a screen. */
function readEntry<T>(stored: Record<string, unknown>, key: SavedDiagnosticKey, isValid: (value: unknown) => value is T): T | null {
  const value = stored[key]
  return isValid(value) ? value : null
}

function readStoredDiagnostics(settings: AppSettings): StoredDiagnostics | null {
  if (!existsSync(diagnosticsPath)) return null
  const stored = readJsonWithBackupSync(diagnosticsPath)
  if (!isRecord(stored)) return null
  if (stored.appVersion !== app.getVersion() || stored.targetKey !== buildTargetKey(settings)) return null

  return {
    appVersion: app.getVersion(),
    targetKey: buildTargetKey(settings),
    validation: readEntry(stored, 'validation', isBackendValidationSummary),
    acceleratorDiagnostics: readEntry(stored, 'acceleratorDiagnostics', isAcceleratorDiagnosticsSummary),
    trainingLaunchDiagnostics: readEntry(stored, 'trainingLaunchDiagnostics', isTrainingLaunchDiagnosticsSummary),
    namVersionInfo: readEntry(stored, 'namVersionInfo', isNamVersionInfo)
  }
}

export function loadSavedDiagnostics(settings: AppSettings): SavedDiagnostics {
  try {
    const stored = readStoredDiagnostics(settings)
    if (!stored) return createEmptySavedDiagnostics()
    return {
      validation: stored.validation,
      acceleratorDiagnostics: stored.acceleratorDiagnostics,
      trainingLaunchDiagnostics: stored.trainingLaunchDiagnostics,
      namVersionInfo: stored.namVersionInfo
    }
  } catch (error) {
    log.warn('Could not read saved diagnostics; showing none:', error)
    return createEmptySavedDiagnostics()
  }
}

/**
 * Results for other settings or another app version are replaced, not merged. A check that
 * finishes after the backend or workspace changed describes an old setup, so it is dropped
 * rather than allowed to replace the results saved for the current one.
 */
export function saveDiagnosticResult<K extends SavedDiagnosticKey>(
  settings: AppSettings,
  currentSettings: AppSettings,
  key: K,
  value: SavedDiagnostics[K]
): void {
  if (buildTargetKey(settings) !== buildTargetKey(currentSettings)) {
    log.info(`Not saving the ${key} diagnostic result: the backend or workspace changed while it ran.`)
    return
  }

  try {
    let stored: StoredDiagnostics | null = null
    try {
      stored = readStoredDiagnostics(settings)
    } catch (error) {
      log.warn('Replacing unreadable saved diagnostics:', error)
    }
    const entries: SavedDiagnostics = stored
      ? {
          validation: stored.validation,
          acceleratorDiagnostics: stored.acceleratorDiagnostics,
          trainingLaunchDiagnostics: stored.trainingLaunchDiagnostics,
          namVersionInfo: stored.namVersionInfo
        }
      : createEmptySavedDiagnostics()
    entries[key] = value
    const next: StoredDiagnostics = { appVersion: app.getVersion(), targetKey: buildTargetKey(settings), ...entries }
    atomicWriteJsonSync(diagnosticsPath, next)
  } catch (error) {
    log.warn(`Could not save the ${key} diagnostic result:`, error)
  }
}
