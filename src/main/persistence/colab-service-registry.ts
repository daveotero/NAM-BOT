// Where the rest of the main process reaches the Colab training service and its settings.
// No Electron imports: the job queue and its tests can import this freely. The app wiring
// (src/main/ipc/colab.ts) fills it at startup and keeps the settings current.
import { DEFAULT_COLAB_SETTINGS, type ColabSettings, type ColabTrainingService } from '../types/colab'

let currentService: ColabTrainingService | null = null
let currentSettings: ColabSettings = { ...DEFAULT_COLAB_SETTINGS }
let signingOut = false

export function setColabSigningOut(value: boolean): void { signingOut = value }
export function isColabSigningOut(): boolean { return signingOut }

/** The app's one Colab service, or null before startup finished or when this build cannot sign in to Google. */
export function getColabService(): ColabTrainingService | null {
  return currentService
}

/** The saved Colab settings (defaults until startup loaded them). Always a fresh copy. */
export function getColabSettings(): ColabSettings {
  return { ...currentSettings }
}

export function setColabService(service: ColabTrainingService | null): void {
  currentService = service
}

export function setColabSettings(settings: ColabSettings): void {
  currentSettings = { ...settings }
}

/** For tests: back to "no service, default settings". */
export function resetColabRegistry(): void {
  signingOut = false
  currentService = null
  currentSettings = { ...DEFAULT_COLAB_SETTINGS }
}
