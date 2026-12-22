import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_COLAB_SETTINGS, createIdleColabStatus, type ColabAuthState, type ColabRendererApi, type ColabSessionStatus } from './colab-api'
import { createColabStore } from './colab-store'

const signedIn: ColabAuthState = { status: 'signed-in', account: { email: 'player@example.com', tier: 'free', signedInAt: '2026-12-10T00:00:00.000Z' } }

function createApi(overrides: Partial<ColabRendererApi> = {}): ColabRendererApi {
  return {
    getAuthState: vi.fn(async (): Promise<ColabAuthState> => ({ status: 'signed-out' })),
    signIn: vi.fn(async () => signedIn),
    cancelSignIn: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => createIdleColabStatus()),
    listGpuOptions: vi.fn(async () => [{ id: 't4', label: 'T4', computeUnitsPerHour: null, eligible: true }]),
    releaseRuntime: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => DEFAULT_COLAB_SETTINGS),
    saveSettings: vi.fn(async (settings) => settings),
    onStatus: vi.fn(() => () => undefined),
    onAuthState: vi.fn(() => () => undefined),
    ...overrides
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('colab store', () => {
  it('tracks independent idle GPU releases and ignores repeated clicks on the same GPU', async () => {
    let finish = (): void => undefined
    const api = createApi({ releaseRuntime: vi.fn(async (id: string) => {
      if (id === 'first') await new Promise<void>(resolve => { finish = resolve })
    }) })
    const store = createColabStore(() => api)
    const first = store.getState().releaseRuntime('first')
    await store.getState().releaseRuntime('first')
    await store.getState().releaseRuntime('second')
    expect(api.releaseRuntime).toHaveBeenCalledTimes(2)
    expect(store.getState().releasingRuntimeIds).toEqual(['first'])
    finish()
    await first
    expect(store.getState().releasingRuntimeIds).toEqual([])
  })

  it('stays inert without a Colab bridge', async () => {
    const store = createColabStore(() => null)
    store.getState().connect()()
    await store.getState().signIn()
    expect(store.getState()).toMatchObject({ available: false, loaded: true, authState: { status: 'signed-out' } })
  })

  it('reads the state on connect and unsubscribes on teardown', async () => {
    const offStatus = vi.fn()
    const offAuth = vi.fn()
    const api = createApi({ getAuthState: vi.fn(async () => signedIn), onStatus: vi.fn(() => offStatus), onAuthState: vi.fn(() => offAuth) })
    const store = createColabStore(() => api)
    const disconnect = store.getState().connect()
    await flush()
    expect(store.getState().authState).toEqual(signedIn)
    expect(store.getState().settings.enabled).toBe(false)
    expect(api.saveSettings).not.toHaveBeenCalled()
    expect(store.getState().gpuOptions).toHaveLength(1)
    disconnect()
    expect(offStatus).toHaveBeenCalledOnce()
    expect(offAuth).toHaveBeenCalledOnce()
  })

  it('keeps a pushed status over an older read', async () => {
    let push: (status: ColabSessionStatus) => void = () => undefined
    const api = createApi({ onStatus: vi.fn((callback) => { push = callback; return () => undefined }) })
    const store = createColabStore(() => api)
    store.getState().connect()
    push({ ...createIdleColabStatus(), phase: 'training', jobId: 'job-1' })
    await flush()
    expect(store.getState().status.phase).toBe('training')
  })

  it('turns Colab on after a successful sign-in', async () => {
    const api = createApi()
    const store = createColabStore(() => api)
    await store.getState().signIn()
    expect(store.getState().settings.enabled).toBe(true)
    expect(store.getState().settings.trainingLocation).toBe('local')
    expect(api.saveSettings).toHaveBeenCalledWith({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
  })

  it('preserves the queue location across unrelated settings saves, disconnection and sign-in', async () => {
    const api = createApi()
    const store = createColabStore(() => api)
    store.setState({ settings: { ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab' } })
    await store.getState().saveSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    await store.getState().signOut()
    expect(store.getState().authState.status).toBe('signed-out')
    expect(store.getState().settings.trainingLocation).toBe('colab')
    await store.getState().signIn()
    expect(store.getState().settings.trainingLocation).toBe('colab')
    expect(api.saveSettings).toHaveBeenCalledOnce()
  })

  it('puts the stored settings back when a save fails', async () => {
    const store = createColabStore(() => createApi({ saveSettings: vi.fn(async () => { throw new Error('disk full') }) }))
    await store.getState().saveSettings({ ...DEFAULT_COLAB_SETTINGS, keepWarmMinutes: 30 })
    expect(store.getState().settings.keepWarmMinutes).toBe(DEFAULT_COLAB_SETTINGS.keepWarmMinutes)
    expect(store.getState().settingsError).toContain('disk full')
  })
})
