import { app } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import log from 'electron-log/main'
import { buildBackendSettingsKey } from '../../shared/backend-settings'
import type {
  AcceleratorDiagnosticsSummary,
  AppSettings,
  BackendValidationSummary,
  NamVersionInfo,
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

function readEntry<T>(stored: Record<string, unknown>, key: SavedDiagnosticKey): T | null {
  const value = stored[key]
  // Entries are written by this module from typed results; the version check below
  // discards files from other app versions, whose result shapes may differ.
  return isRecord(value) ? value as T : null
}

function readStoredDiagnostics(settings: AppSettings): StoredDiagnostics | null {
  if (!existsSync(diagnosticsPath)) return null
  const stored = readJsonWithBackupSync(diagnosticsPath)
  if (!isRecord(stored)) return null
  if (stored.appVersion !== app.getVersion() || stored.targetKey !== buildTargetKey(settings)) return null

  return {
    appVersion: app.getVersion(),
    targetKey: buildTargetKey(settings),
    validation: readEntry<BackendValidationSummary>(stored, 'validation'),
    acceleratorDiagnostics: readEntry<AcceleratorDiagnosticsSummary>(stored, 'acceleratorDiagnostics'),
    trainingLaunchDiagnostics: readEntry<TrainingLaunchDiagnosticsSummary>(stored, 'trainingLaunchDiagnostics'),
    namVersionInfo: readEntry<NamVersionInfo>(stored, 'namVersionInfo')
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

/** Results for other settings or another app version are replaced, not merged. */
export function saveDiagnosticResult<K extends SavedDiagnosticKey>(
  settings: AppSettings,
  key: K,
  value: SavedDiagnostics[K]
): void {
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
