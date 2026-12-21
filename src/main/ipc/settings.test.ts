import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultSettings, type AppSettings, type BackendValidationSummary } from '../types'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const harness = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  send: vi.fn(),
  validateBackend: vi.fn(),
  inspectAcceleratorDiagnostics: vi.fn(),
  saveDiagnosticResult: vi.fn(),
  loadSavedDiagnostics: vi.fn(),
  settings: null as AppSettings | null
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: harness.send } }], fromWebContents: () => null },
  ipcMain: { handle: (name: string, handler: Handler) => harness.handlers.set(name, handler) },
  dialog: {}
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../persistence/settingsStore', () => ({
  loadSettings: () => harness.settings,
  saveSettings: (settings: AppSettings) => settings
}))
vi.mock('../persistence/diagnosticsStore', () => ({
  loadSavedDiagnostics: harness.loadSavedDiagnostics,
  saveDiagnosticResult: harness.saveDiagnosticResult
}))
vi.mock('../backend/adapter', () => ({
  detectCondaOnPath: vi.fn(),
  getNamVersionInfo: vi.fn(),
  inspectAcceleratorDiagnostics: harness.inspectAcceleratorDiagnostics,
  inspectTrainingLaunchDiagnostics: vi.fn(),
  validateBackend: harness.validateBackend
}))
vi.mock('../jobs/queueManager', () => ({
  getQueueManager: () => ({ setSettings: vi.fn(), setKnownNamVersion: vi.fn() })
}))

async function startIpc(): Promise<typeof import('./settings')> {
  vi.resetModules()
  harness.handlers.clear()
  const settingsIpc = await import('./settings')
  settingsIpc.setupIpcHandlers()
  return settingsIpc
}

beforeEach(() => {
  harness.send.mockReset()
  harness.validateBackend.mockReset()
  harness.inspectAcceleratorDiagnostics.mockReset()
  harness.saveDiagnosticResult.mockReset()
  harness.loadSavedDiagnostics.mockReset()
  harness.settings = { ...defaultSettings }
})

describe('backend validation IPC', () => {
  it('shares one run between simultaneous requests', async () => {
    await startIpc()
    let finish: (summary: Partial<BackendValidationSummary>) => void = () => undefined
    harness.validateBackend.mockImplementation(() => new Promise((resolve) => { finish = resolve }))

    const fromSettings = harness.handlers.get('settings:validate')?.({})
    const fromDiagnostics = harness.handlers.get('settings:validate')?.({})
    expect(harness.validateBackend).toHaveBeenCalledTimes(1)
    finish({ overallOk: true })
    await expect(fromSettings).resolves.toMatchObject({ overallOk: true })
    await expect(fromDiagnostics).resolves.toMatchObject({ overallOk: true })
    expect(harness.send).toHaveBeenCalledTimes(1)

    // A later request runs a new validation instead of reusing the finished one.
    harness.validateBackend.mockResolvedValue({ overallOk: false })
    await expect(harness.handlers.get('settings:validate')?.({})).resolves.toMatchObject({ overallOk: false })
    expect(harness.validateBackend).toHaveBeenCalledTimes(2)
  })

  it('does not validate when the handlers are registered', async () => {
    await startIpc()
    expect(harness.validateBackend).not.toHaveBeenCalled()
  })
})

describe('saved diagnostics IPC', () => {
  it('saves each finished check for the settings it ran with', async () => {
    await startIpc()
    harness.validateBackend.mockResolvedValue({ overallOk: true })
    harness.inspectAcceleratorDiagnostics.mockResolvedValue({ status: 'ready' })

    await harness.handlers.get('settings:validate')?.({})
    await harness.handlers.get('settings:getAcceleratorDiagnostics')?.({})

    expect(harness.saveDiagnosticResult).toHaveBeenCalledWith(harness.settings, harness.settings, 'validation', expect.objectContaining({ overallOk: true }))
    expect(harness.saveDiagnosticResult).toHaveBeenCalledWith(harness.settings, harness.settings, 'acceleratorDiagnostics', { status: 'ready' })
  })

  it('passes the settings current when a check finishes, so a stale result can be dropped', async () => {
    await startIpc()
    const ranWith = harness.settings
    let finish: (summary: unknown) => void = () => undefined
    harness.inspectAcceleratorDiagnostics.mockImplementation(() => new Promise((resolve) => { finish = resolve }))

    const check = harness.handlers.get('settings:getAcceleratorDiagnostics')?.({})
    const changed: AppSettings = { ...defaultSettings, environmentName: 'other-env' }
    await harness.handlers.get('settings:save')?.({}, changed)
    finish({ status: 'ready' })
    await check

    expect(harness.saveDiagnosticResult).toHaveBeenCalledWith(ranWith, changed, 'acceleratorDiagnostics', { status: 'ready' })
  })

  it('returns the saved results for the current settings without running a check', async () => {
    await startIpc()
    const saved = { validation: null, acceleratorDiagnostics: null, trainingLaunchDiagnostics: null, namVersionInfo: null }
    harness.loadSavedDiagnostics.mockReturnValue(saved)

    expect(harness.handlers.get('settings:getSavedDiagnostics')?.({})).toBe(saved)
    expect(harness.loadSavedDiagnostics).toHaveBeenCalledWith(harness.settings)
    expect(harness.validateBackend).not.toHaveBeenCalled()
  })
})
