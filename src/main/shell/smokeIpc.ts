import { ipcMain } from 'electron'
import type { AcceleratorDiagnosticsSummary, BackendCheckResult, BackendValidationSummary, TrainingLaunchDiagnosticsSummary } from '../types'
import { isDesktopShellSmoke } from './smokeBootstrap'
import { setColabService, setColabSettings } from '../persistence/colab-service-registry'
import { loadColabSettings } from '../persistence/colab-settings-store'
import type { ColabAuthState } from '../types/colab'

/** Exercise the real queue's authorization check without creating an OAuth or GPU client. */
export function initializeSmokeColab(): void {
  if (!isDesktopShellSmoke) return
  let auth: ColabAuthState = { status: 'signed-out' }
  setColabSettings(loadColabSettings())
  setColabService({
    getAuthState: () => auth,
    signIn: async () => {
      auth = { status: 'signed-in', account: { email: 'studio@example.test', tier: 'pro', signedInAt: new Date().toISOString() } }
      return auth
    },
    signOut: async () => { auth = { status: 'signed-out' } },
    getStatus: () => ({ phase: 'idle', jobId: null, runtime: null, message: '', guidance: null, nextRetryAt: null,
      attempt: 0, reconnectCount: 0, warmUntil: null, updatedAt: new Date().toISOString() }),
    listGpuOptions: async () => [],
    getResumableJobs: async () => [],
    runJob: async () => { throw new Error('Training is disabled during desktop shell tests') },
    onAuthState: () => () => undefined,
    onStatus: () => () => undefined,
    cancelJob: async () => undefined,
    cancelSignIn: () => undefined,
    updateSettings: () => undefined,
    releaseRuntime: async () => undefined,
    dispose: async () => undefined
  })
}

/** Only used by isolated shell tests. No backend detection, network or training. */
export function installDesktopSmokeIpc(): void {
  if (!isDesktopShellSmoke) return
  const unchecked = (title: string): BackendCheckResult => ({ ok: false, code: 'unknown', title, message: 'Not checked' })
  const validation: BackendValidationSummary = {
    overallOk: false,
    checkedAt: new Date().toISOString(),
    condaReachable: { ok: false, code: 'conda_not_found', title: 'Conda', message: 'Desktop shell test' },
    environmentReachable: unchecked('Environment'),
    pythonReachable: unchecked('Python'),
    namInstalled: unchecked('NAM'),
    namFullAvailable: unchecked('NAM trainer')
  }
  const accelerator: AcceleratorDiagnosticsSummary = {
    checkedAt: validation.checkedAt, status: 'not_checked', issue: 'not_checked', headline: 'Desktop shell test', detail: 'Backend probes are disabled during shell tests.',
    pythonVersion: null, pythonExecutable: null, pythonPlatform: null, torchImportOk: null, torchVersion: null, torchCudaVersion: null, hipVersion: null,
    namVersion: null, lightningPackage: null, lightningVersion: null, cudaAvailable: null, cudaDeviceCount: null, deviceName: null, mpsAvailable: null,
    namImportOk: null, lightningImportOk: null, lightningCudaAvailable: null, hostNvidiaSmiAvailable: null, hostNvidiaGpuName: null, hostDriverVersion: null, errors: []
  }
  const launch: TrainingLaunchDiagnosticsSummary = {
    checkedAt: validation.checkedAt, status: 'not_checked', issue: 'not_checked', headline: 'Desktop shell test', detail: 'Training is disabled during shell tests.',
    workspaceRoot: null, workspacePath: null, appExecutablePath: null, processArch: process.arch, nodePtyHelperPath: null,
    nodePtyHelperExists: null, nodePtyHelperExecutable: null, nodePtyHelperMode: null, nodePtyHelperError: null, checks: [], errors: []
  }
  const fixtures: Record<string, unknown> = {
    'settings:detectConda': { found: false, executablePath: null, source: null },
    'settings:getSavedDiagnostics': { validation: null, acceleratorDiagnostics: null, trainingLaunchDiagnostics: null, namVersionInfo: null },
    'settings:validate': validation,
    'settings:getAcceleratorDiagnostics': accelerator,
    'settings:getTrainingLaunchDiagnostics': launch,
    'settings:getNamVersionInfo': { installedVersion: null, latestVersion: null, isUpToDate: null, checkStatus: 'error', errorMessage: 'Desktop shell test' }
  }
  for (const [channel, value] of Object.entries(fixtures)) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, () => value)
  }
  for (const channel of ['jobs:enqueue', 'jobs:enqueueMany', 'jobs:resumeQueue', 'jobs:retry', 'jobs:exportModel']) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, () => { throw new Error('Training is disabled during desktop shell tests') })
  }
}
