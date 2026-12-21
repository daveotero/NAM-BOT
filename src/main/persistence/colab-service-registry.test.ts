import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_COLAB_SETTINGS,
  type ColabAuthState,
  type ColabGpuOption,
  type ColabJobResult,
  type ColabSessionStatus,
  type ColabSettings,
  type ColabTrainingService
} from '../types/colab'
import {
  getColabService,
  getColabSettings,
  resetColabRegistry,
  setColabService,
  setColabSettings
} from './colab-service-registry'

const FAKE_TIME = '2026-01-01T00:00:00.000Z'

function createFakeService(): ColabTrainingService {
  const authState: ColabAuthState = { status: 'signed-out' }
  const status: ColabSessionStatus = {
    phase: 'idle',
    jobId: null,
    runtime: null,
    message: 'Idle',
    guidance: null,
    nextRetryAt: null,
    attempt: 0,
    reconnectCount: 0,
    warmUntil: null,
    updatedAt: FAKE_TIME
  }
  const result: ColabJobResult = {
    outcome: 'canceled',
    exitCode: null,
    message: 'Canceled',
    guidance: null,
    downloadedFiles: [],
    epochsCompleted: 0,
    lastEsr: null,
    gpu: null,
    reconnectCount: 0,
    restartCount: 0,
    queueWaitMs: 0,
    startedAt: FAKE_TIME,
    finishedAt: FAKE_TIME
  }
  const unsubscribe = (): void => undefined
  return {
    getAuthState: vi.fn((): ColabAuthState => authState),
    signIn: vi.fn(async (): Promise<ColabAuthState> => authState),
    cancelSignIn: vi.fn((): void => undefined),
    signOut: vi.fn(async (): Promise<void> => undefined),
    getStatus: vi.fn((): ColabSessionStatus => status),
    listGpuOptions: vi.fn(async (): Promise<ColabGpuOption[]> => []),
    runJob: vi.fn(async (): Promise<ColabJobResult> => result),
    cancelJob: vi.fn(async (): Promise<void> => undefined),
    releaseRuntime: vi.fn(async (): Promise<void> => undefined),
    updateSettings: vi.fn((): void => undefined),
    onStatus: vi.fn((): (() => void) => unsubscribe),
    onAuthState: vi.fn((): (() => void) => unsubscribe),
    dispose: vi.fn(async (): Promise<void> => undefined),
    getResumableJobs: vi.fn(async (): Promise<string[]> => [])
  }
}

function createCustomSettings(): ColabSettings {
  return {
    enabled: true,
    trainingLocation: 'colab',
    preferredGpu: 'fake-gpu',
    keepWarmMinutes: 25,
    maxQueueWaitMinutes: 90,
    fallbackToLocal: true,
    releaseOnQuit: false
  }
}

afterEach(() => {
  resetColabRegistry()
})

describe('colab service registry', () => {
  it('starts with no service and the default settings', () => {
    expect(getColabService()).toBeNull()
    expect(getColabSettings()).toEqual(DEFAULT_COLAB_SETTINGS)
  })

  it('stores the service and returns the same object', () => {
    const service = createFakeService()

    setColabService(service)

    expect(getColabService()).toBe(service)
    expect(getColabService()).toBe(service)
  })

  it('replaces and clears the service', () => {
    const first = createFakeService()
    const second = createFakeService()

    setColabService(first)
    setColabService(second)
    expect(getColabService()).toBe(second)

    setColabService(null)
    expect(getColabService()).toBeNull()
  })

  it('does not call into the service when storing or returning it', () => {
    const service = createFakeService()

    setColabService(service)
    getColabService()

    expect(service.getStatus).not.toHaveBeenCalled()
    expect(service.updateSettings).not.toHaveBeenCalled()
    expect(service.dispose).not.toHaveBeenCalled()
  })

  it('stores the settings it is given', () => {
    setColabSettings(createCustomSettings())

    expect(getColabSettings()).toEqual(createCustomSettings())
  })

  it('keeps a copy, so changing the object passed in does not change the stored settings', () => {
    const settings = createCustomSettings()
    setColabSettings(settings)

    settings.enabled = false
    settings.preferredGpu = 'fake-other-gpu'
    settings.keepWarmMinutes = 1

    expect(getColabSettings()).not.toBe(settings)
    expect(getColabSettings()).toEqual(createCustomSettings())
  })

  it('returns a fresh copy, so changing a returned object does not change later results', () => {
    setColabSettings(createCustomSettings())

    const returned = getColabSettings()
    returned.enabled = false
    returned.preferredGpu = 'fake-other-gpu'
    returned.maxQueueWaitMinutes = 5

    expect(getColabSettings()).not.toBe(returned)
    expect(getColabSettings()).toEqual(createCustomSettings())
  })

  it('never hands out or changes DEFAULT_COLAB_SETTINGS itself', () => {
    const expectedDefaults: ColabSettings = { ...DEFAULT_COLAB_SETTINGS }

    const returned = getColabSettings()
    expect(returned).not.toBe(DEFAULT_COLAB_SETTINGS)
    returned.enabled = !returned.enabled
    returned.preferredGpu = 'fake-other-gpu'

    expect(DEFAULT_COLAB_SETTINGS).toEqual(expectedDefaults)
    expect(getColabSettings()).toEqual(expectedDefaults)
  })

  it('goes back to no service and the default settings after resetColabRegistry', () => {
    setColabService(createFakeService())
    setColabSettings(createCustomSettings())

    resetColabRegistry()

    expect(getColabService()).toBeNull()
    expect(getColabSettings()).toEqual(DEFAULT_COLAB_SETTINGS)
    expect(getColabSettings()).not.toBe(DEFAULT_COLAB_SETTINGS)
  })
})
