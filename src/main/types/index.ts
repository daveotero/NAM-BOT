import { DEFAULT_PRESET_ID } from '../../shared/training'
import { areDesktopNotificationsAvailable } from '../../shared/notifications'

export type BackendMode = 'conda-name' | 'conda-prefix'

export interface AppSettings {
  condaExecutablePath: string | null
  backendMode: BackendMode
  environmentName: string | null
  environmentPrefixPath: string | null
  defaultOutputRoot: string | null
  defaultWorkspaceRoot: string | null
  defaultPresetId: string
  autoOpenResultsFolder: boolean
  notificationsEnabled: boolean
  defaultAuthorName: string
  defaultAuthorUrl: string
}

export const defaultSettings: AppSettings = {
  condaExecutablePath: process.platform === 'win32' ? 'conda.exe' : 'conda',
  backendMode: 'conda-name',
  environmentName: 'nam',
  environmentPrefixPath: null,
  defaultOutputRoot: null,
  defaultWorkspaceRoot: null,
  defaultPresetId: DEFAULT_PRESET_ID,
  autoOpenResultsFolder: false,
  notificationsEnabled: areDesktopNotificationsAvailable(process.platform),
  defaultAuthorName: '',
  defaultAuthorUrl: ''
}

export interface BackendCheckResult {
  ok: boolean
  code: string
  title: string
  message: string
  detail?: string
  suggestion?: string
}

export interface BackendValidationSummary {
  settingsKey?: string
  checkedAt: string
  condaReachable: BackendCheckResult
  environmentReachable: BackendCheckResult
  pythonReachable: BackendCheckResult
  namInstalled: BackendCheckResult
  namFullAvailable: BackendCheckResult
  overallOk: boolean
}

export type AcceleratorDiagnosticsStatus =
  | 'ready'
  | 'advisory'
  | 'cpu_only'
  | 'not_visible'
  | 'not_checked'
  | 'error'

export type AcceleratorDiagnosticsIssue =
  | 'not_checked'
  | 'conda_not_configured'
  | 'conda_unreachable'
  | 'environment_not_configured'
  | 'probe_launch_failed'
  | 'probe_payload_missing'
  | 'probe_payload_malformed'
  | 'lightning_security_check_failed'
  | 'lightning_vulnerable'
  | 'torch_missing'
  | 'torch_import_failed'
  | 'nam_missing'
  | 'nam_import_failed'
  | 'lightning_mismatch'
  | 'torch_cpu_only'
  | 'cuda_not_visible'
  | 'cuda_ready'
  | 'mps_ready'
  | 'rocm_ready'

export interface AcceleratorDiagnosticsSummary {
  checkedAt: string
  status: AcceleratorDiagnosticsStatus
  issue: AcceleratorDiagnosticsIssue
  headline: string
  detail: string
  suggestion?: string
  pythonVersion: string | null
  pythonExecutable: string | null
  pythonPlatform: string | null
  torchImportOk: boolean | null
  torchVersion: string | null
  torchCudaVersion: string | null
  hipVersion: string | null
  namVersion: string | null
  lightningPackage: string | null
  lightningVersion: string | null
  cudaAvailable: boolean | null
  cudaDeviceCount: number | null
  deviceName: string | null
  mpsAvailable: boolean | null
  namImportOk: boolean | null
  lightningImportOk: boolean | null
  lightningCudaAvailable: boolean | null
  hostNvidiaSmiAvailable: boolean | null
  hostNvidiaGpuName: string | null
  hostDriverVersion: string | null
  errors: string[]
}

export type TrainingLaunchDiagnosticsStatus =
  | 'ready'
  | 'advisory'
  | 'not_checked'
  | 'error'

export type TrainingLaunchDiagnosticsIssue =
  | 'ready'
  | 'not_checked'
  | 'conda_not_configured'
  | 'conda_unreachable'
  | 'environment_not_configured'
  | 'lightning_security_check_failed'
  | 'lightning_vulnerable'
  | 'workspace_unwritable'
  | 'pty_launch_failed'
  | 'pty_launch_timeout'
  | 'pty_payload_missing'
  | 'nam_full_pty_failed'
  | 'nam_full_pty_timeout'
  | 'mac_app_on_dmg'
  | 'mac_app_translocated'
  | 'bare_conda_path'

export type TrainingLaunchCheckStatus = 'pass' | 'warn' | 'fail' | 'skip'

export interface TrainingLaunchCheckResult {
  status: TrainingLaunchCheckStatus
  code: string
  title: string
  message: string
  detail?: string
  suggestion?: string
  command?: string
  outputTail?: string
}

export interface TrainingLaunchDiagnosticsSummary {
  checkedAt: string
  status: TrainingLaunchDiagnosticsStatus
  issue: TrainingLaunchDiagnosticsIssue
  headline: string
  detail: string
  suggestion?: string
  workspaceRoot: string | null
  workspacePath: string | null
  appExecutablePath: string | null
  processArch: string
  nodePtyHelperPath: string | null
  nodePtyHelperExists: boolean | null
  nodePtyHelperExecutable: boolean | null
  nodePtyHelperMode: string | null
  nodePtyHelperError: string | null
  checks: TrainingLaunchCheckResult[]
  errors: string[]
}

export interface CondaDiscoverySummary {
  checkedAt: string
  isOnPath: boolean
  command: string
  resolvedPath: string | null
}

export interface NamVersionInfo {
  installedVersion: string | null
  latestVersion: string | null
  isUpToDate: boolean | null
  latestReleaseUrl: string | null
  publishedAt: string | null
  checkStatus: 'ok' | 'offline' | 'rate_limited' | 'error'
  errorMessage?: string
  checkedAt?: string
}
