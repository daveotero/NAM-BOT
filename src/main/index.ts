import { isDesktopShellSmoke } from './shell/smokeBootstrap'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  shell,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
  type NativeImage
} from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'
import log from 'electron-log/main'
import { existsSync, mkdirSync } from 'fs'
import { getCurrentSettings, setupIpcHandlers } from './ipc/settings'
import { setupJobIpcHandlers } from './ipc/jobs'
import { setupPresetIpcHandlers } from './ipc/presets'
import { setupLogsIpcHandlers } from './ipc/logs'
import { checkForUpdatesNow, checkForUpdatesOnStartup, setupUpdateIpcHandlers } from './ipc/updates'
import { COLAB_CRASH_TIMEOUT_MS, createColabQuitGate, initializeColab, isPendingSignInUrl, needsColabShutdown, setupColabIpcHandlers, shutdownColab } from './ipc/colab'
import { getQueueManager } from './jobs/queueManager'
import type { JobRuntimeState, JobStatus } from './types/jobs'
import { installApplicationMenu } from './shell/appMenu'
import { loadSettings } from './persistence/settingsStore'
import { getUserPresetsPath } from './persistence/presetStore'
import type { AppCommand } from '../shared/appShell'
import { createQuitGuard } from './shell/quitGuard'
import { getWindowChromeOptions } from './shell/windowChrome'
import { observeShellWindow, setupWindowShellIpc } from './shell/windowState'
import { initializeSmokeColab, installDesktopSmokeIpc } from './shell/smokeIpc'
import { createAppDialogs } from './shell/appDialogs'
import { createAppCommands } from './shell/appCommands'
import { createJobNotifier } from './shell/jobNotifications'
import { configureAppIdentity, getWindowsAppDetails } from './shell/appIdentity'
import { isTrustedExternalUrl } from './shell/externalLinks'

const appIdentity = configureAppIdentity(app, process.platform)
const ownsInstance = app.requestSingleInstanceLock()
if (!ownsInstance) app.exit(0)

log.initialize()

const isDev = !app.isPackaged
const PROJECT_URL = 'https://github.com/daveotero/nam-bot'
const ISSUE_TRACKER_URL = 'https://github.com/daveotero/nam-bot/issues'
const NAM_GITHUB_URL = 'https://github.com/sdatkinson/neural-amp-modeler'
const ACTIVE_JOB_STATUSES: JobStatus[] = ['preparing', 'running', 'stopping', 'finalizing']
const TRAINING_POWER_SAVE_BLOCKER_TYPE = process.platform === 'win32'
  ? 'prevent-display-sleep'
  : 'prevent-app-suspension'

log.transports.file.level = 'info'
log.transports.console.level = 'debug'

const userDataPath = app.getPath('userData')
const logPath = join(userDataPath, 'logs')
if (!existsSync(logPath)) {
  mkdirSync(logPath, { recursive: true })
}
log.transports.file.resolvePathFn = () => join(logPath, 'nam-bot.log')

log.info('=== NAM-BOT STARTING ===')
log.info(`Version: ${app.getVersion()}`)
log.info(`User data path: ${userDataPath}`)
log.info(`Is dev: ${isDev}`)

let crashing = false
process.on('uncaughtException', (error) => {
  log.error('Uncaught Exception:', error)
  if (crashing) return
  crashing = true
  getQueueManager().shutdownSync('unexpected error')
  stopTrainingPowerSaveBlocker()
  // The error box blocks the event loop and app.exit skips will-quit, so the Colab runtime
  // is released (or the time limit passes) before either.
  void shutdownColab(COLAB_CRASH_TIMEOUT_MS).finally(() => {
    dialog.showErrorBox('Unexpected Error', `An unexpected error occurred:\n${error.message}`)
    app.exit(1)
  })
})

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled Rejection:', reason)
})


interface RendererErrorPayload {
  message: string
  stack?: string
  source?: string
  fileName?: string
  line?: number
  column?: number
  isUnhandledRejection?: boolean
}

let mainWindow: BrowserWindow | null = null
const appDialogs = createAppDialogs(() => mainWindow)
const appCommands = createAppCommands({ getWindow: () => mainWindow, focusWindow: focusMainWindow, hasModal: appDialogs.hasPending })
let trainingPowerSaveBlockerId: number | null = null
const maybeShowJobNotification = createJobNotifier({
  isEnabled: () => getCurrentSettings().notificationsEnabled,
  navigate: (path) => {
    focusMainWindow()
    sendAppCommand({ type: 'navigate', path })
  }
})
const guardQuit = createQuitGuard({
  hasActiveWork: hasActiveTrainingWork,
  confirmQuit: async (): Promise<boolean> => {
    const result = await showMainMessageBox({
      type: 'warning',
      title: 'Training is still running',
      message: 'Closing NAM-BOT right now will force-stop the active training job.',
      detail: 'Choose "Keep Training" to leave the app open, or "Quit and Stop Training" to close the app and terminate the training process.',
      buttons: ['Keep Training', 'Quit and Stop Training'],
      cancelId: 0,
      defaultId: 0,
      noLink: true
    })
    return result.response === 1
  },
  quit: () => app.quit(),
  onError: (error: unknown) => log.error('Could not confirm application quit:', error)
})

function showMainMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  if (mainWindow && !mainWindow.isDestroyed()) focusMainWindow()
  return appDialogs.show(options)
}

app.setAboutPanelOptions({
  applicationName: appIdentity.name,
  applicationVersion: app.getVersion(),
  version: app.getVersion(),
  copyright: 'MIT License',
  website: PROJECT_URL
})

function sendAppCommand(command: AppCommand): void {
  appCommands.send(command)
}

async function openPathInShell(targetPath: string): Promise<void> {
  const errorMessage = await shell.openPath(targetPath)
  if (errorMessage) {
    log.warn(`Failed to open path "${targetPath}": ${errorMessage}`)
  }
}

function resolveWorkspaceRoot(): string {
  const configuredWorkspaceRoot = loadSettings().defaultWorkspaceRoot?.trim()
  return configuredWorkspaceRoot && configuredWorkspaceRoot.length > 0
    ? configuredWorkspaceRoot
    : join(userDataPath, 'workspaces')
}

interface WindowIcon {
  path: string
  image: NativeImage
}

function resolveWindowIcon(): WindowIcon | undefined {
  const candidatePaths = [
    join(app.getAppPath(), 'build', 'icon.ico'),
    join(app.getAppPath(), 'build', 'icon.png'),
    join(__dirname, '../../build/icon.ico'),
    join(__dirname, '../../build/icon.png'),
    join(__dirname, '../../../build/icon.ico'),
    join(__dirname, '../../../build/icon.png'),
    join(process.resourcesPath, 'icon.ico'),
    join(process.resourcesPath, 'icon.png')
  ]

  for (const candidatePath of candidatePaths) {
    if (!existsSync(candidatePath)) {
      continue
    }

    const icon = nativeImage.createFromPath(candidatePath)
    if (!icon.isEmpty()) {
      log.info(`Using window icon from: ${candidatePath}`)
      return { path: candidatePath, image: icon }
    }
  }

  log.warn('No usable window icon found for BrowserWindow.')
  return undefined
}

function hasActiveTrainingWork(): boolean {
  if (isDesktopShellSmoke && process.env.NAM_BOT_DESKTOP_SHELL_ACTIVE === '1') return true
  const queueManager = getQueueManager()
  return queueManager.isQueueProcessing()
    || queueManager.getQueue().some((runtime) => ACTIVE_JOB_STATUSES.includes(runtime.status))
}

function updateTrainingPowerSaveBlocker(): void {
  if (hasActiveTrainingWork()) {
    if (trainingPowerSaveBlockerId == null || !powerSaveBlocker.isStarted(trainingPowerSaveBlockerId)) {
      trainingPowerSaveBlockerId = powerSaveBlocker.start(TRAINING_POWER_SAVE_BLOCKER_TYPE)
      log.info(`Started training power save blocker (${TRAINING_POWER_SAVE_BLOCKER_TYPE}): ${trainingPowerSaveBlockerId}`)
    }
    return
  }

  stopTrainingPowerSaveBlocker()
}

function stopTrainingPowerSaveBlocker(): void {
  if (trainingPowerSaveBlockerId == null) {
    return
  }

  if (powerSaveBlocker.isStarted(trainingPowerSaveBlockerId)) {
    powerSaveBlocker.stop(trainingPowerSaveBlockerId)
    log.info(`Stopped training power save blocker: ${trainingPowerSaveBlockerId}`)
  }

  trainingPowerSaveBlockerId = null
}

async function showAboutDialog(): Promise<void> {
  const result = await showMainMessageBox({
    type: 'info',
    title: 'About NAM-BOT',
    message: `NAM-BOT ${app.getVersion()}`,
    detail: 'Neural Amp Modeler Training Manager\nMIT licensed desktop frontend for creating, queueing, and monitoring NAM training jobs.',
    buttons: ['Close', 'Credits Screen', 'Project Website'],
    cancelId: 0,
    defaultId: 0,
    noLink: true
  })

  if (result.response === 1) {
    sendAppCommand({ type: 'navigate', path: '/about' })
  }

  if (result.response === 2) {
    await shell.openExternal(PROJECT_URL)
  }
}

async function showManualUpdateCheckDialog(): Promise<void> {
  try {
    const status = await checkForUpdatesNow()
    if (status.checkError) {
      await showMainMessageBox({
        type: 'warning',
        title: 'Update Check Failed',
        message: 'NAM-BOT could not check for updates right now.',
        detail: `${status.checkError}${status.lastCheckedAt ? `\nLast successful check: ${new Date(status.lastCheckedAt).toLocaleString()}.` : ''}`,
        buttons: ['Close'],
        noLink: true
      })
      return
    }

    if (status.state === 'update-available' && status.latestVersion) {
      const result = await showMainMessageBox({
        type: 'info',
        title: 'Update Available',
        message: `NAM-BOT ${status.latestVersion} is available.`,
        detail: `You are currently running NAM-BOT ${status.currentVersion}.`,
        buttons: status.releaseUrl ? ['Open Release Page', 'Close'] : ['Close'],
        cancelId: status.releaseUrl ? 1 : 0,
        defaultId: 0,
        noLink: true
      })

      if (result.response === 0 && status.releaseUrl) {
        await shell.openExternal(status.releaseUrl)
      }
      return
    }

    if (status.state === 'up-to-date') {
      await showMainMessageBox({
        type: 'info',
        title: 'No Updates Available',
        message: `NAM-BOT ${status.currentVersion} is up to date.`,
        detail: status.lastCheckedAt
          ? `Checked GitHub Releases at ${new Date(status.lastCheckedAt).toLocaleString()}.`
          : 'Checked GitHub Releases just now.',
        buttons: ['Close'],
        defaultId: 0,
        noLink: true
      })
      return
    }

    await showMainMessageBox({
      type: 'warning',
      title: 'Update Check Failed',
      message: 'NAM-BOT could not confirm the latest release right now.',
      detail: 'The app will keep your last known update state. Check your internet connection and try again.',
      buttons: ['Close'],
      defaultId: 0,
      noLink: true
    })
  } catch (error) {
    log.error('Manual update dialog flow failed:', error)
    await showMainMessageBox({
      type: 'error',
      title: 'Update Check Failed',
      message: 'NAM-BOT could not complete the manual update check.',
      detail: error instanceof Error ? error.message : String(error),
      buttons: ['Close'],
      defaultId: 0,
      noLink: true
    })
  }
}

function focusMainWindow(): void {
  if (!mainWindow) {
    createWindow()
    return
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }

  mainWindow.show()
  mainWindow.focus()
}

function updateWindowProgress(): void {
  if (!mainWindow) {
    return
  }

  const queue = getQueueManager().getQueue()
  const activeRuntime = queue.find((runtime) => ACTIVE_JOB_STATUSES.includes(runtime.status))

  if (!activeRuntime) {
    mainWindow.setProgressBar(-1)
    return
  }

  const percent = activeRuntime.terminalProgress?.percent
  if (typeof percent === 'number' && Number.isFinite(percent) && percent >= 0) {
    mainWindow.setProgressBar(Math.max(0, Math.min(1, percent / 100)))
    return
  }

  mainWindow.setProgressBar(2)
}

function setupShellIntegrations(): void {
  const queueManager = getQueueManager()

  queueManager.on('queueUpdated', () => {
    updateTrainingPowerSaveBlocker()
    updateWindowProgress()
  })

  queueManager.on('jobUpdated', (runtime: JobRuntimeState) => {
    updateTrainingPowerSaveBlocker()
    updateWindowProgress()
    maybeShowJobNotification(runtime)
  })
}

function createWindow(): void {
  log.info('Creating main window...')
  const windowIcon = resolveWindowIcon()
  const bundledRendererPath = join(__dirname, '../renderer/index.html')
  const bundledRendererUrl = pathToFileURL(bundledRendererPath)

  mainWindow = new BrowserWindow({
    ...getWindowChromeOptions(process.platform),
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    backgroundColor: '#09090b',
    icon: windowIcon?.image,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  if (process.platform === 'win32') {
    mainWindow.setMenuBarVisibility(false)
    mainWindow.setAppDetails(getWindowsAppDetails({
      isPackaged: app.isPackaged,
      executablePath: process.execPath,
      appPath: app.getAppPath(),
      iconPath: windowIcon?.path
    }))
  }
  observeShellWindow(mainWindow)

  mainWindow.on('ready-to-show', () => {
    log.info('Window ready to show')
    if (windowIcon) {
      mainWindow?.setIcon(windowIcon.image)
    }
    mainWindow?.show()
    updateWindowProgress()
  })

  const isTrustedRendererUrl = (targetUrl: string): boolean => {
    try {
      const parsedUrl = new URL(targetUrl)
      if (isDev && process.env['ELECTRON_RENDERER_URL']) {
        return parsedUrl.origin === new URL(process.env['ELECTRON_RENDERER_URL']).origin
      }
      return parsedUrl.protocol === 'file:' && parsedUrl.pathname === bundledRendererUrl.pathname
    } catch {
      return false
    }
  }

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) {
      event.preventDefault()
      log.warn('Blocked unexpected renderer navigation:', targetUrl)
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isTrustedExternalUrl(details.url) || isPendingSignInUrl(details.url)) {
      void shell.openExternal(new URL(details.url).toString())
    } else {
      log.warn('Blocked untrusted or malformed external URL:', details.url)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })

  mainWindow.on('close', guardQuit)

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    log.info(`Loading dev URL: ${process.env['ELECTRON_RENDERER_URL']}`)
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    log.info('Loading production build')
    mainWindow.loadFile(bundledRendererPath)
  }

  // Environment checks run when Diagnostics opens or a job needs them, not at launch:
  // each one starts Conda and Python, and several load PyTorch.
  mainWindow.webContents.once('did-finish-load', () => {
    if (isDesktopShellSmoke) return
    void checkForUpdatesOnStartup()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function setupRendererErrorLogging(): void {
  ipcMain.on('renderer:error', (_event, payload: RendererErrorPayload) => {
    const label = payload.isUnhandledRejection ? 'Renderer unhandled rejection' : 'Renderer error'
    log.error(`${label}: ${payload.message}`, {
      source: payload.source ?? payload.fileName,
      line: payload.line,
      column: payload.column
    })
    if (payload.stack) {
      log.error(payload.stack)
    }
  })
}

app.whenReady().then(() => {
  if (!ownsInstance) return
  log.info('App ready')
  
  // Colab comes first: the app must be ready (token encryption), and the job queue, built while
  // its IPC handlers are set up, reaches the service and the saved sign-in as it loads.
  if (isDesktopShellSmoke) initializeSmokeColab()
  else initializeColab()

  // Setup IPC handlers
  setupIpcHandlers()
  setupJobIpcHandlers()
  setupPresetIpcHandlers()
  setupLogsIpcHandlers()
  setupUpdateIpcHandlers()
  setupColabIpcHandlers()

  installDesktopSmokeIpc()
  setupRendererErrorLogging()
  setupWindowShellIpc(() => mainWindow)
  appDialogs.install()
  appCommands.install()
  setupShellIntegrations()
  installApplicationMenu({
    isDev,
    checkForUpdates: () => {
      if (isDesktopShellSmoke) return
      void showManualUpdateCheckDialog()
    },
    openLogsFolder: () => {
      if (!existsSync(logPath)) {
        mkdirSync(logPath, { recursive: true })
      }
      void openPathInShell(logPath)
    },
    openWorkspaceFolder: () => {
      const workspaceRoot = resolveWorkspaceRoot()
      if (!existsSync(workspaceRoot)) {
        mkdirSync(workspaceRoot, { recursive: true })
      }
      void openPathInShell(workspaceRoot)
    },
    openPresetsFolder: () => {
      const presetsPath = getUserPresetsPath()
      if (!existsSync(presetsPath)) {
        mkdirSync(presetsPath, { recursive: true })
      }
      void openPathInShell(presetsPath)
    },
    sendAppCommand,
    showAboutDialog: () => {
      void showAboutDialog()
    },
    openProjectSite: () => {
      void shell.openExternal(PROJECT_URL)
    },
    openIssueTracker: () => {
      void shell.openExternal(ISSUE_TRACKER_URL)
    },
    openNamGitHub: () => {
      void shell.openExternal(NAM_GITHUB_URL)
    }
  })

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  log.info('All windows closed')
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('second-instance', focusMainWindow)
app.on('before-quit', guardQuit)
// Releasing the Colab runtime is a network call, so the first will-quit is held (for a few
// seconds at most) while the service shuts down; it then quits again and passes straight through.
const colabQuitGate = createColabQuitGate({
  needsShutdown: needsColabShutdown,
  shutdown: () => shutdownColab(),
  quit: () => app.quit()
})
let localShutdownDone = false
app.on('will-quit', (event) => {
  if (!localShutdownDone) {
    localShutdownDone = true
    getQueueManager().shutdownSync('app shutdown')
    stopTrainingPowerSaveBlocker()
  }
  if (!colabQuitGate(event)) {
    log.info('Waiting for the Colab session to shut down before quitting...')
    return
  }
  log.info('=== NAM-BOT SHUTTING DOWN ===')
})
