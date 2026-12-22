// App wiring for Colab remote training: creates the one ColabTrainingService with real Electron
// dependencies, exposes it to the renderer over colab:* IPC channels, pushes its status and
// sign-in events to every window, and shuts it down on quit.
//
// Other main-process code (the job queue) reaches the service and the settings through
// ../persistence/colab-service-registry, which has no Electron imports.
import { BrowserWindow, ipcMain, safeStorage, shell } from 'electron'
import log from 'electron-log/main'
import { createColabTrainingService } from '../colab'
import { resolveColabOAuthClient } from '../persistence/colab-oauth-client'
import { getColabService, getColabSettings, isColabSigningOut, setColabService, setColabSettings, setColabSigningOut } from '../persistence/colab-service-registry'
import { effectiveColabLimit, normalizeColabSettings } from '../types/colab'
import { createColabStateStore, getColabTokenFilePath, loadColabSettings, saveColabSettings } from '../persistence/colab-settings-store'
import { createColabTokenStore } from '../persistence/colab-token-store'
import type {
  ColabAuthState,
  ColabGpuOption,
  ColabSessionStatus,
  ColabSettings,
  ColabTrainingService
} from '../types/colab'

export { getColabService, getColabSettings } from '../persistence/colab-service-registry'

export const COLAB_STATUS_EVENT = 'colab:status'
export const COLAB_AUTH_STATE_EVENT = 'colab:auth-state'
/** Long enough to delete a runtime (one HTTPS call), short enough that quitting never feels stuck. */
export const COLAB_QUIT_TIMEOUT_MS = 8000
/** After a crash the app should be gone quickly, so the release gets less time. */
export const COLAB_CRASH_TIMEOUT_MS = 5000

const GOOGLE_SIGN_IN_HOST = 'accounts.google.com'

let startupProblem: string | null = null
let stopForwardingEvents: (() => void) | null = null
let pendingShutdown: Promise<void> | null = null

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function broadcast(channel: string, payload: ColabSessionStatus | ColabAuthState): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue
    window.webContents.send(channel, payload)
  }
}

/** The service opens exactly one kind of page: Google's sign-in. Anything else is refused. */
export async function openGoogleSignInPage(url: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Colab sign-in produced a malformed address')
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== GOOGLE_SIGN_IN_HOST) {
    throw new Error('Colab sign-in tried to open a page that is not Google sign-in')
  }
  await shell.openExternal(parsed.toString())
}

/**
 * True only for the address of the sign-in that is waiting right now, so the app's
 * "open the sign-in page again" link works without trusting all of accounts.google.com.
 */
export function isPendingSignInUrl(url: string): boolean {
  const state = getColabService()?.getAuthState()
  if (state?.status !== 'signing-in') return false
  try {
    const pending = new URL(state.authUrl)
    return pending.protocol === 'https:' && pending.hostname === GOOGLE_SIGN_IN_HOST && new URL(url).href === pending.href
  } catch {
    return false
  }
}

/** What the renderer sees when the service could not be created: a stable, signed-out-looking app, not a crash. */
function unavailableAuthState(): ColabAuthState {
  return {
    status: 'error',
    message: startupProblem ?? 'Colab training is still starting. Try again in a moment.',
    needsReauth: false
  }
}

function unavailableStatus(): ColabSessionStatus {
  return {
    phase: 'idle',
    jobId: null,
    runtime: null,
    message: startupProblem ?? 'Colab training is not ready yet.',
    guidance: null,
    nextRetryAt: null,
    attempt: 0,
    reconnectCount: 0,
    warmUntil: null,
    updatedAt: new Date().toISOString()
  }
}

/**
 * Creates the app's Colab service (once) and starts forwarding its events to the windows.
 * Call after `app.whenReady()`: token encryption is not available before that. A failure here
 * is logged and leaves the rest of the app working; the colab:* handlers then report it.
 */
export function initializeColab(): ColabTrainingService | null {
  const existing = getColabService()
  if (existing) return existing

  const settings = loadColabSettings()
  setColabSettings(settings)

  try {
    const oauth = resolveColabOAuthClient()
    if (oauth.client) {
      log.info(`Colab: Google OAuth client loaded (${oauth.source === 'build' ? 'built in' : 'development file'})`)
    } else {
      log.warn(`Colab: sign-in is unavailable. ${oauth.problem ?? ''}`)
    }

    const tokenStore = createColabTokenStore({
      filePath: getColabTokenFilePath(),
      cipher: safeStorage,
      logger: { warn: (message: string): void => log.warn(message), error: (message: string): void => log.error(message) }
    })

    const service = createColabTrainingService({
      oauthClient: oauth.client,
      tokenStore,
      stateStore: createColabStateStore(),
      openExternal: openGoogleSignInPage,
      settings,
      logger: log
    })

    const stopStatus = service.onStatus((status: ColabSessionStatus): void => broadcast(COLAB_STATUS_EVENT, status))
    const stopAuth = service.onAuthState((state: ColabAuthState): void => broadcast(COLAB_AUTH_STATE_EVENT, state))
    stopForwardingEvents = (): void => {
      stopStatus()
      stopAuth()
    }
    startupProblem = null
    setColabService(service)
    return service
  } catch (error) {
    startupProblem = `Colab training could not start: ${describeError(error)}`
    log.error('Colab: could not create the training service:', error)
    return null
  }
}

/** Saves the settings, then tells the registry and the running service. Returns what was stored. */
export function applyColabSettings(input: unknown): ColabSettings {
  const settings = normalizeColabSettings(input)
  const auth = getColabService()?.getAuthState() ?? { status: 'signed-out' }
  // Editing an unrelated setting while offline must not erase (or transfer)
  // a saved preference. Only a new opt-in needs current paid verification.
  const previous = getColabSettings()
  const unchanged = previous.maxSimultaneousJobs === 2 && settings.maxSimultaneousJobs === 2 &&
    previous.parallelSignedInAt === settings.parallelSignedInAt
  if (!unchanged && (isColabSigningOut() || effectiveColabLimit(settings, auth) !== 2)) {
    settings.maxSimultaneousJobs = 1
    delete settings.parallelSignedInAt
  }
  const saved = saveColabSettings(settings)
  setColabSettings(saved)
  getColabService()?.updateSettings(saved)
  return saved
}

type ColabIpcHandler = (...args: unknown[]) => unknown

function handle(method: string, handler: ColabIpcHandler): void {
  ipcMain.handle(`colab:${method}`, async (_event, ...args: unknown[]): Promise<unknown> => {
    try {
      return await handler(...args)
    } catch (error) {
      log.error(`Colab IPC colab:${method} failed:`, error)
      throw error
    }
  })
}

export function setupColabIpcHandlers(): void {
  handle('getAuthState', (): ColabAuthState => getColabService()?.getAuthState() ?? unavailableAuthState())
  handle('signIn', async (): Promise<ColabAuthState> => {
    const service = getColabService()
    return service ? service.signIn() : unavailableAuthState()
  })
  handle('cancelSignIn', (): void => {
    getColabService()?.cancelSignIn()
  })
  handle('signOut', async (): Promise<void> => {
    if (isColabSigningOut()) return
    setColabSigningOut(true)
    try {
      await getColabService()?.signOut()
    } finally {
      setColabSigningOut(false)
    }
  })
  handle('getStatus', (): ColabSessionStatus => getColabService()?.getStatus() ?? unavailableStatus())
  handle('listGpuOptions', async (): Promise<ColabGpuOption[]> => {
    const service = getColabService()
    return service ? service.listGpuOptions() : []
  })
  handle('releaseRuntime', async (runtimeId: unknown): Promise<void> => {
    if (typeof runtimeId !== 'string' || !runtimeId) throw new Error('Select the Colab GPU to release.')
    await getColabService()?.releaseRuntime(runtimeId)
  })
  handle('getSettings', (): ColabSettings => getColabSettings())
  // Only the queue can change routing. A delayed GPU/settings save cannot bypass consent.
  handle('saveSettings', (settings: unknown): ColabSettings => applyColabSettings({
    ...normalizeColabSettings(settings), trainingLocation: getColabSettings().trainingLocation
  }))
}

/**
 * Disposes the service for app quit (the service deletes its runtime when releaseOnQuit is on).
 * Never rejects and never takes longer than `timeoutMs`: a runtime that could not be deleted in
 * time is remembered in the session state file and handled on the next launch.
 */
export function shutdownColab(timeoutMs: number = COLAB_QUIT_TIMEOUT_MS): Promise<void> {
  // A second caller (quit during a crash shutdown, say) waits for the same release.
  if (pendingShutdown) return pendingShutdown
  const service = getColabService()
  if (!service) return Promise.resolve()
  setColabService(null)
  startupProblem = 'NAM-BOT is closing.'
  pendingShutdown = disposeWithin(service, timeoutMs).finally(() => {
    pendingShutdown = null
  })
  return pendingShutdown
}

/** True while there is a service to dispose or a disposal still running. */
export function needsColabShutdown(): boolean {
  return pendingShutdown !== null || getColabService() !== null
}

async function disposeWithin(service: ColabTrainingService, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => service.dispose()).then((): 'disposed' => 'disposed'),
      timedOut
    ])
    if (outcome === 'timeout') {
      log.warn(`Colab: shutdown did not finish within ${timeoutMs} ms; quitting anyway.`)
    }
  } catch (error) {
    log.error('Colab: shutdown failed; quitting anyway:', error)
  } finally {
    if (timer) clearTimeout(timer)
    // Kept until the service is done, so any window still open sees the last states.
    stopForwardingEvents?.()
    stopForwardingEvents = null
  }
}

interface PreventableEvent {
  preventDefault: () => void
}

interface ColabQuitGateOptions {
  /** False when there is nothing to shut down: quit then proceeds at once. */
  needsShutdown: () => boolean
  shutdown: () => Promise<void>
  /** Asks the app to quit again once the shutdown is over. */
  quit: () => void
}

/**
 * For the app's `will-quit` event. Returns true when quitting may go on now. The first time
 * there is a service to dispose it holds the quit, runs the shutdown and then quits again.
 */
export function createColabQuitGate(options: ColabQuitGateOptions): (event: PreventableEvent) => boolean {
  let state: 'pending' | 'running' | 'done' = 'pending'
  return (event: PreventableEvent): boolean => {
    if (state === 'done') return true
    if (state === 'pending' && !options.needsShutdown()) {
      state = 'done'
      return true
    }
    event.preventDefault()
    if (state === 'running') return false
    state = 'running'
    void options.shutdown()
      .catch((error: unknown) => log.error('Colab: quit shutdown failed:', error))
      .finally(() => {
        state = 'done'
        // Next tick, not now: a quick shutdown finishes while Electron is still handling the
        // prevented will-quit, and it ignores app.quit() there, which would leave the app running.
        setImmediate(options.quit)
      })
    return false
  }
}
