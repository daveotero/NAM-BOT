import { app } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import log from 'electron-log/main'
import { DEFAULT_COLAB_SETTINGS, normalizeColabSettings, type ColabSettings, type ColabStateStore } from '../types/colab'
import { atomicWriteFileSync, atomicWriteJsonSync, readJsonWithBackupSync, removeFileIfExistsSync } from './atomicFile'

const SETTINGS_FILE = 'colab-settings.json'
const STATE_FILE = 'colab-session-state.json'
const TOKEN_FILE = 'colab-auth.json'

// Resolved on use, not at import: the paths follow app.setPath and tests can point userData at a temp folder.
function userDataFile(name: string): string {
  return join(app.getPath('userData'), name)
}

export function getColabTokenFilePath(): string {
  return userDataFile(TOKEN_FILE)
}

/** Saved Colab settings, range-checked; defaults when there is no file or it cannot be read. */
export function loadColabSettings(): ColabSettings {
  const settingsPath = userDataFile(SETTINGS_FILE)
  try {
    if (existsSync(settingsPath)) {
      return normalizeColabSettings(readJsonWithBackupSync(settingsPath))
    }
  } catch (error) {
    log.error('Failed to load Colab settings:', error)
  }
  return { ...DEFAULT_COLAB_SETTINGS }
}

/** Range-checks and saves; returns what was stored. Throws when the file cannot be written. */
export function saveColabSettings(settings: unknown): ColabSettings {
  const normalized = normalizeColabSettings(settings)
  try {
    atomicWriteJsonSync(userDataFile(SETTINGS_FILE), normalized)
    return normalized
  } catch (error) {
    log.error('Failed to save Colab settings:', error)
    throw error
  }
}

/**
 * The service's own note about its runtime (ids only, no secrets), kept as a plain file so a
 * restarted app can find and reuse or delete a runtime it left behind.
 */
export function createColabStateStore(): ColabStateStore {
  return {
    load: (): string | null => {
      const statePath = userDataFile(STATE_FILE)
      try {
        // Returned as written: the service owns the format and its validation.
        return existsSync(statePath) ? readFileSync(statePath, 'utf-8') : null
      } catch (error) {
        log.warn('Could not read the saved Colab session state; starting without it:', error)
        return null
      }
    },
    save: (serialized: string): void => {
      try {
        atomicWriteFileSync(userDataFile(STATE_FILE), serialized, { backup: false })
      } catch (error) {
        log.error('Failed to save the Colab session state:', error)
        throw error
      }
    },
    clear: (): void => {
      try {
        removeFileIfExistsSync(userDataFile(STATE_FILE))
      } catch (error) {
        log.error('Failed to clear the Colab session state:', error)
      }
    }
  }
}
