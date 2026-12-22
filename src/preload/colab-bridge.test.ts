import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ColabAuthState, ColabSessionStatus, ColabSettings } from '../main/types/colab'
import type { NamBotApi } from './index'

const exposed = vi.hoisted((): { api: NamBotApi | null } => ({ api: null }))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: NamBotApi): void => { exposed.api = api } },
  ipcRenderer: Object.assign(new EventEmitter(), { invoke: vi.fn(), send: vi.fn() }),
  webUtils: {}
}))
import { ipcRenderer } from 'electron'

type ColabBridge = NamBotApi['colab']

function getColab(): ColabBridge {
  if (!exposed.api) throw new Error('Preload did not expose the bridge')
  return exposed.api.colab
}

function createStatus(message: string): ColabSessionStatus {
  return {
    phase: 'training',
    jobId: 'fake-job-id',
    runtime: { id: 'fake-runtime-id', gpu: 'T4', startedAt: '2026-01-01T00:00:00.000Z' },
    message,
    guidance: null,
    nextRetryAt: null,
    attempt: 1,
    reconnectCount: 0,
    warmUntil: null,
    updatedAt: '2026-01-01T00:05:00.000Z'
  }
}

beforeAll(async () => {
  vi.stubGlobal('window', { addEventListener: vi.fn() })
  await import('./index')
})

afterAll(() => {
  vi.unstubAllGlobals()
})

beforeEach(() => {
  vi.mocked(ipcRenderer.invoke).mockReset()
  ipcRenderer.removeAllListeners('colab:status')
  ipcRenderer.removeAllListeners('colab:auth-state')
})

describe('preload colab bridge', () => {
  it('exposes the colab section on the bridge', () => {
    expect(Object.keys(getColab()).sort()).toEqual([
      'cancelSignIn',
      'getAuthState',
      'getSettings',
      'getStatus',
      'listGpuOptions',
      'onAuthState',
      'onStatus',
      'releaseRuntime',
      'saveSettings',
      'signIn',
      'signOut'
    ])
  })

  const calls: Array<[string, (colab: ColabBridge) => Promise<unknown>]> = [
    ['getAuthState', (colab: ColabBridge): Promise<unknown> => colab.getAuthState()],
    ['signIn', (colab: ColabBridge): Promise<unknown> => colab.signIn()],
    ['cancelSignIn', (colab: ColabBridge): Promise<unknown> => colab.cancelSignIn()],
    ['signOut', (colab: ColabBridge): Promise<unknown> => colab.signOut()],
    ['getStatus', (colab: ColabBridge): Promise<unknown> => colab.getStatus()],
    ['listGpuOptions', (colab: ColabBridge): Promise<unknown> => colab.listGpuOptions()],
    ['getSettings', (colab: ColabBridge): Promise<unknown> => colab.getSettings()]
  ]

  it.each(calls)('%s invokes its own channel and resolves with the reply', async (
    method: string,
    call: (colab: ColabBridge) => Promise<unknown>
  ) => {
    const reply = { fakeReplyFor: method }
    vi.mocked(ipcRenderer.invoke).mockResolvedValue(reply)

    await expect(call(getColab())).resolves.toBe(reply)

    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(`colab:${method}`)
  })

  it('releases only the selected Colab runtime', async () => {
    vi.mocked(ipcRenderer.invoke).mockResolvedValue(undefined)
    await getColab().releaseRuntime('runtime-2')
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith('colab:releaseRuntime', 'runtime-2')
  })

  it('saveSettings invokes colab:saveSettings with the settings and resolves with what was stored', async () => {
    const settings: ColabSettings = {
      enabled: true,
      trainingLocation: 'colab',
      preferredGpu: 'fake-gpu',
      keepWarmMinutes: 500,
      maxQueueWaitMinutes: 30,
      fallbackToLocal: true,
      releaseOnQuit: false
    }
    const stored: ColabSettings = { ...settings, keepWarmMinutes: 120 }
    vi.mocked(ipcRenderer.invoke).mockResolvedValue(stored)

    await expect(getColab().saveSettings(settings)).resolves.toBe(stored)

    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith('colab:saveSettings', settings)
    expect(vi.mocked(ipcRenderer.invoke).mock.calls[0]?.[1]).toBe(settings)
  })

  it('onStatus delivers only the status and stops after unsubscribing', () => {
    const first = createStatus('Training on Colab')
    const second = createStatus('Still training on Colab')
    const callback = vi.fn<(status: ColabSessionStatus) => void>()

    const unsubscribe = getColab().onStatus(callback)
    expect(ipcRenderer.listenerCount('colab:status')).toBe(1)
    expect(ipcRenderer.listenerCount('colab:auth-state')).toBe(0)

    ipcRenderer.emit('colab:status', { privileged: true }, first)
    expect(callback).toHaveBeenCalledExactlyOnceWith(first)
    expect(callback.mock.calls[0]?.[0]).toBe(first)

    unsubscribe()
    expect(ipcRenderer.listenerCount('colab:status')).toBe(0)

    ipcRenderer.emit('colab:status', { privileged: true }, second)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('onAuthState delivers only the auth state and stops after unsubscribing', () => {
    const first: ColabAuthState = {
      status: 'signed-in',
      account: { email: 'fake-user@example.invalid', tier: 'free', signedInAt: '2026-01-01T00:00:00.000Z' }
    }
    const second: ColabAuthState = { status: 'signed-out' }
    const callback = vi.fn<(state: ColabAuthState) => void>()

    const unsubscribe = getColab().onAuthState(callback)
    expect(ipcRenderer.listenerCount('colab:auth-state')).toBe(1)
    expect(ipcRenderer.listenerCount('colab:status')).toBe(0)

    ipcRenderer.emit('colab:auth-state', { privileged: true }, first)
    expect(callback).toHaveBeenCalledExactlyOnceWith(first)
    expect(callback.mock.calls[0]?.[0]).toBe(first)

    unsubscribe()
    expect(ipcRenderer.listenerCount('colab:auth-state')).toBe(0)

    ipcRenderer.emit('colab:auth-state', { privileged: true }, second)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('keeps status and auth-state events apart', () => {
    const onStatus = vi.fn<(status: ColabSessionStatus) => void>()
    const onAuthState = vi.fn<(state: ColabAuthState) => void>()
    const stopStatus = getColab().onStatus(onStatus)
    const stopAuthState = getColab().onAuthState(onAuthState)
    const status = createStatus('Preparing')
    const authState: ColabAuthState = { status: 'error', message: 'Sign-in failed', needsReauth: true }

    ipcRenderer.emit('colab:status', { privileged: true }, status)
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(status)
    expect(onAuthState).not.toHaveBeenCalled()

    ipcRenderer.emit('colab:auth-state', { privileged: true }, authState)
    expect(onAuthState).toHaveBeenCalledExactlyOnceWith(authState)
    expect(onStatus).toHaveBeenCalledTimes(1)

    stopStatus()
    stopAuthState()
    expect(ipcRenderer.listenerCount('colab:status')).toBe(0)
    expect(ipcRenderer.listenerCount('colab:auth-state')).toBe(0)
  })

  it('unsubscribing one listener leaves another subscriber of the same event attached', () => {
    const kept = vi.fn<(status: ColabSessionStatus) => void>()
    const removed = vi.fn<(status: ColabSessionStatus) => void>()
    const stopKept = getColab().onStatus(kept)
    const stopRemoved = getColab().onStatus(removed)
    const status = createStatus('Downloading the model')

    stopRemoved()
    ipcRenderer.emit('colab:status', { privileged: true }, status)

    expect(kept).toHaveBeenCalledExactlyOnceWith(status)
    expect(removed).not.toHaveBeenCalled()

    stopKept()
    expect(ipcRenderer.listenerCount('colab:status')).toBe(0)
  })
})
