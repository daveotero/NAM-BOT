import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COLAB_SETTINGS, type ColabSettings, type ColabTrainingServiceDeps } from '../types/colab'

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>

interface FakeWindow {
  isDestroyed: () => boolean
  webContents: { isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> }
}

const harness = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  windows: [] as FakeWindow[],
  openExternal: vi.fn(),
  create: vi.fn(),
  stored: null as ColabSettings | null
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => harness.windows },
  ipcMain: { handle: (name: string, handler: Handler) => harness.handlers.set(name, handler) },
  safeStorage: {},
  shell: { openExternal: harness.openExternal }
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../colab', () => ({ createColabTrainingService: harness.create }))
vi.mock('../persistence/colab-oauth-client', () => ({
  resolveColabOAuthClient: () => ({ client: null, source: 'none', problem: 'none configured' })
}))
vi.mock('../persistence/colab-token-store', () => ({
  createColabTokenStore: () => ({ load: () => null, save: vi.fn(), clear: vi.fn() })
}))
vi.mock('../persistence/colab-settings-store', () => ({
  createColabStateStore: () => ({ load: () => null, save: vi.fn(), clear: vi.fn() }),
  getColabTokenFilePath: () => 'colab-auth.json',
  loadColabSettings: () => harness.stored,
  saveColabSettings: (value: ColabSettings) => ({ ...value, keepWarmMinutes: Math.min(value.keepWarmMinutes, 120) })
}))

interface FakeService {
  statusListeners: Set<(value: unknown) => void>
  authListeners: Set<(value: unknown) => void>
  getAuthState: ReturnType<typeof vi.fn>
  signIn: ReturnType<typeof vi.fn>
  cancelSignIn: ReturnType<typeof vi.fn>
  signOut: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
  listGpuOptions: ReturnType<typeof vi.fn>
  releaseRuntime: ReturnType<typeof vi.fn>
  updateSettings: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  onStatus: (listener: (value: unknown) => void) => () => void
  onAuthState: (listener: (value: unknown) => void) => () => void
}

function createService(): FakeService {
  const statusListeners = new Set<(value: unknown) => void>()
  const authListeners = new Set<(value: unknown) => void>()
  return {
    statusListeners,
    authListeners,
    getAuthState: vi.fn(() => ({ status: 'signed-out' })),
    signIn: vi.fn(async () => ({ status: 'signed-out' })),
    cancelSignIn: vi.fn(),
    signOut: vi.fn(async () => undefined),
    getStatus: vi.fn(() => ({ phase: 'idle' })),
    listGpuOptions: vi.fn(async () => [{ id: 'T4', label: 'T4', computeUnitsPerHour: null, eligible: true }]),
    releaseRuntime: vi.fn(async () => undefined),
    updateSettings: vi.fn(),
    dispose: vi.fn(async () => undefined),
    onStatus: (listener) => { statusListeners.add(listener); return () => { statusListeners.delete(listener) } },
    onAuthState: (listener) => { authListeners.add(listener); return () => { authListeners.delete(listener) } }
  }
}

function createFakeWindow(destroyed: boolean = false): FakeWindow {
  return { isDestroyed: () => destroyed, webContents: { isDestroyed: () => destroyed, send: vi.fn() } }
}

async function load(parallelJobs = false): Promise<typeof import('./colab')> {
  vi.resetModules()
  harness.handlers.clear()
  const { COLAB_FEATURES } = await import('../../shared/colab-features')
  COLAB_FEATURES.parallelJobs = parallelJobs
  const colab = await import('./colab')
  return colab
}

function call(method: string, ...args: unknown[]): Promise<unknown> {
  const handler = harness.handlers.get(`colab:${method}`)
  if (!handler) throw new Error(`No handler for ${method}`)
  return handler({}, ...args)
}

let service: FakeService

beforeEach(() => {
  service = createService()
  harness.windows = []
  harness.openExternal.mockReset()
  harness.create.mockReset()
  harness.create.mockImplementation(() => service)
  harness.stored = { ...DEFAULT_COLAB_SETTINGS, enabled: true }
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Colab IPC', () => {
  it('registers one handler per renderer method', async () => {
    const colab = await load()
    colab.setupColabIpcHandlers()

    expect([...harness.handlers.keys()].sort()).toEqual([
      'cancelSignIn', 'getAuthState', 'getSettings', 'getStatus', 'listGpuOptions',
      'releaseRuntime', 'saveSettings', 'signIn', 'signOut'
    ].map((name) => `colab:${name}`))
  })

  it('creates one service with the saved settings and forwards each method', async () => {
    const colab = await load()
    colab.initializeColab()
    colab.initializeColab()
    colab.setupColabIpcHandlers()

    expect(harness.create).toHaveBeenCalledTimes(1)
    expect(harness.create).toHaveBeenCalledWith(expect.objectContaining({ settings: harness.stored, oauthClient: null }))
    expect(colab.getColabService()).toBe(service)
    await expect(call('getAuthState')).resolves.toEqual({ status: 'signed-out' })
    await call('signIn')
    await call('cancelSignIn')
    await call('signOut')
    await expect(call('getStatus')).resolves.toEqual({ phase: 'idle' })
    await expect(call('listGpuOptions')).resolves.toHaveLength(1)
    await expect(call('releaseRuntime')).rejects.toThrow('Select the Colab GPU')
    await call('releaseRuntime', 'runtime-b')
    expect(service.releaseRuntime).toHaveBeenCalledWith('runtime-b')
    for (const spy of [service.signIn, service.cancelSignIn, service.signOut, service.releaseRuntime]) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
  })

  it('accepts two trainers only for the paid sign-in that explicitly opted in', async () => {
    const colab = await load(true)
    colab.initializeColab()
    colab.setupColabIpcHandlers()
    const settings = { ...DEFAULT_COLAB_SETTINGS, enabled: true, maxSimultaneousJobs: 2, parallelSignedInAt: 'old' }
    for (const tier of ['free', 'unknown', 'pro', 'pro_plus']) {
      service.getAuthState.mockReturnValue({ status: 'signed-in', account: { tier, signedInAt: 'current', email: 'paid@example.test' } })
      await expect(call('saveSettings', settings)).resolves.toMatchObject({ maxSimultaneousJobs: 1 })
      await expect(call('saveSettings', { ...settings, parallelSignedInAt: 'current' })).resolves.toMatchObject({
        maxSimultaneousJobs: tier.startsWith('pro') ? 2 : 1
      })
    }
  })

  it('refuses a second trainer to a paid sign-in while the option is not offered', async () => {
    const colab = await load()
    colab.initializeColab()
    colab.setupColabIpcHandlers()
    service.getAuthState.mockReturnValue({ status: 'signed-in', account: { tier: 'pro', signedInAt: 'current', email: 'paid@example.test' } })
    await expect(call('saveSettings', { ...DEFAULT_COLAB_SETTINGS, enabled: true, maxSimultaneousJobs: 2, parallelSignedInAt: 'current' }))
      .resolves.toMatchObject({ maxSimultaneousJobs: 1 })
    expect(colab.getColabSettings().parallelSignedInAt).toBeUndefined()
  })

  it('keeps a saved paid limit during unrelated offline edits but allows an immediate downgrade', async () => {
    const colab = await load(true)
    colab.initializeColab()
    colab.setupColabIpcHandlers()
    const settings = { ...DEFAULT_COLAB_SETTINGS, enabled: true, maxSimultaneousJobs: 2, parallelSignedInAt: 'current' }
    const account = { signedInAt: 'current', email: 'paid@example.test', tier: 'pro' }
    service.getAuthState.mockReturnValue({ status: 'signed-in', account })
    await call('saveSettings', settings)
    service.getAuthState.mockReturnValue({ status: 'signed-in', account: { ...account, tier: 'unknown' } })
    await expect(call('saveSettings', { ...settings, preferredGpu: 'T4' })).resolves.toMatchObject({
      maxSimultaneousJobs: 2, parallelSignedInAt: 'current', preferredGpu: 'T4'
    })
    await expect(call('saveSettings', { ...settings, maxSimultaneousJobs: 1 })).resolves.toMatchObject({ maxSimultaneousJobs: 1 })
    expect(colab.getColabSettings().parallelSignedInAt).toBeUndefined()
    await expect(call('saveSettings', settings)).resolves.toMatchObject({ maxSimultaneousJobs: 1 })
  })

  it('stores settings, then updates the registry and the service with the stored values', async () => {
    const colab = await load()
    colab.initializeColab()
    colab.setupColabIpcHandlers()

    await call('saveSettings', { ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'both', keepWarmMinutes: 500 })

    expect(service.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ keepWarmMinutes: 120 }))
    expect(colab.getColabSettings().keepWarmMinutes).toBe(120)
    await expect(call('getSettings')).resolves.toMatchObject({ keepWarmMinutes: 120, trainingLocation: 'local' })
  })

  it('pushes status and sign-in events to every live window', async () => {
    const colab = await load()
    const live = [createFakeWindow(), createFakeWindow()]
    const gone = createFakeWindow(true)
    harness.windows = [...live, gone]
    colab.initializeColab()

    for (const listener of service.statusListeners) listener({ phase: 'training' })
    for (const listener of service.authListeners) listener({ status: 'signed-out' })

    for (const window of live) {
      expect(window.webContents.send).toHaveBeenCalledWith('colab:status', { phase: 'training' })
      expect(window.webContents.send).toHaveBeenCalledWith('colab:auth-state', { status: 'signed-out' })
    }
    expect(gone.webContents.send).not.toHaveBeenCalled()
  })

  it('stays usable when the service cannot be created', async () => {
    harness.create.mockImplementation(() => { throw new Error('boom') })
    const colab = await load()

    expect(colab.initializeColab()).toBeNull()
    colab.setupColabIpcHandlers()

    await expect(call('getAuthState')).resolves.toMatchObject({ status: 'error', message: expect.stringContaining('boom') })
    await expect(call('getStatus')).resolves.toMatchObject({ phase: 'idle', runtime: null })
    await expect(call('listGpuOptions')).resolves.toEqual([])
    await expect(call('signIn')).resolves.toMatchObject({ status: 'error' })
  })

  it('opens only the Google sign-in page', async () => {
    const colab = await load()
    colab.initializeColab()
    const deps: ColabTrainingServiceDeps = harness.create.mock.calls[0][0]

    await deps.openExternal('https://accounts.google.com/o/oauth2/v2/auth?client_id=x')
    await expect(deps.openExternal('https://accounts.google.com.evil.test/')).rejects.toThrow()
    await expect(deps.openExternal('http://accounts.google.com/')).rejects.toThrow()
    await expect(deps.openExternal('file:///c:/x')).rejects.toThrow()
    await expect(deps.openExternal('not a url')).rejects.toThrow()
    expect(harness.openExternal).toHaveBeenCalledTimes(1)
  })
})

describe('sign-in link', () => {
  it('trusts only the address of the sign-in that is waiting', async () => {
    const colab = await load()
    colab.initializeColab()
    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=abc'

    expect(colab.isPendingSignInUrl(authUrl)).toBe(false)
    service.getAuthState.mockReturnValue({ status: 'signing-in', authUrl })
    expect(colab.isPendingSignInUrl(authUrl)).toBe(true)
    expect(colab.isPendingSignInUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=other')).toBe(false)
    expect(colab.isPendingSignInUrl('not a url')).toBe(false)
  })
})

describe('Colab shutdown', () => {
  it('disposes once, unsubscribes and clears the service', async () => {
    const colab = await load()
    colab.initializeColab()

    await colab.shutdownColab()
    await colab.shutdownColab()

    expect(service.dispose).toHaveBeenCalledTimes(1)
    expect(service.statusListeners.size).toBe(0)
    expect(service.authListeners.size).toBe(0)
    expect(colab.getColabService()).toBeNull()
  })

  it('gives up after the timeout when dispose hangs', async () => {
    vi.useFakeTimers()
    service.dispose.mockImplementation(() => new Promise(() => undefined))
    const colab = await load()
    colab.initializeColab()
    const done = vi.fn()

    void colab.shutdownColab(1000).then(done)
    await vi.advanceTimersByTimeAsync(999)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalled()
  })

  it('does not reject when dispose fails', async () => {
    service.dispose.mockRejectedValue(new Error('offline'))
    const colab = await load()
    colab.initializeColab()

    await expect(colab.shutdownColab()).resolves.toBeUndefined()
  })

  it('makes a quit that arrives during a shutdown wait for the same release', async () => {
    let finish: () => void = () => undefined
    service.dispose.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    const colab = await load()
    colab.initializeColab()
    const first = vi.fn()
    const second = vi.fn()

    void colab.shutdownColab(colab.COLAB_CRASH_TIMEOUT_MS).then(first)
    void colab.shutdownColab().then(second)
    await Promise.resolve()
    expect(colab.needsColabShutdown()).toBe(true)
    expect(second).not.toHaveBeenCalled()

    finish()
    await vi.waitFor(() => expect(second).toHaveBeenCalled())
    expect(first).toHaveBeenCalled()
    expect(service.dispose).toHaveBeenCalledTimes(1)
    expect(colab.needsColabShutdown()).toBe(false)
  })

  it('holds quit once while shutting down, then lets it through', async () => {
    const colab = await load()
    let finish: () => void = () => undefined
    const quit = vi.fn()
    const shutdown = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const gate = colab.createColabQuitGate({ needsShutdown: () => true, shutdown, quit })
    const event = { preventDefault: vi.fn() }

    expect(gate(event)).toBe(false)
    expect(gate(event)).toBe(false)
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    finish()
    await vi.waitFor(() => expect(quit).toHaveBeenCalledTimes(1))
    expect(gate(event)).toBe(true)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
  })

  it('does not hold quit when there is nothing to shut down', async () => {
    const colab = await load()
    const event = { preventDefault: vi.fn() }
    const gate = colab.createColabQuitGate({ needsShutdown: () => false, shutdown: vi.fn(), quit: vi.fn() })

    expect(gate(event)).toBe(true)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })
})
