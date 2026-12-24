import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COLAB_SETTINGS, type ColabSettings } from '../types/colab'
import { createColabStateStore, getColabTokenFilePath, loadColabSettings, saveColabSettings } from './colab-settings-store'

const harness = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: (): string => harness.userData } }))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const custom: ColabSettings = {
  maxSimultaneousJobs: 1,
  trainingLocation: 'colab',
  enabled: true,
  preferredGpu: 'T4',
  keepWarmMinutes: 25,
  maxQueueWaitMinutes: 90,
  fallbackToLocal: true,
  releaseOnQuit: false
}

beforeEach(() => {
  harness.userData = mkdtempSync(join(tmpdir(), 'nam-bot-colab-settings-'))
})

afterEach(() => {
  rmSync(harness.userData, { recursive: true, force: true })
})

describe('Colab settings persistence', () => {
  it('returns the defaults when nothing was saved', () => {
    expect(loadColabSettings()).toEqual(DEFAULT_COLAB_SETTINGS)
  })

  it.each([undefined, null, '2', true, -1, 1.9, 3])('defaults legacy or invalid concurrency %s to one', value => {
    writeFileSync(join(harness.userData, 'colab-settings.json'), JSON.stringify({
      maxSimultaneousJobs: value, parallelSignedInAt: 'old'
    }))
    expect(loadColabSettings()).toEqual(DEFAULT_COLAB_SETTINGS)
    expect(loadColabSettings().maxSimultaneousJobs).toBe(1)
  })

  it('drops a saved limit of two while the second Colab GPU is not offered', () => {
    writeFileSync(join(harness.userData, 'colab-settings.json'), JSON.stringify({
      ...custom, maxSimultaneousJobs: 2, parallelSignedInAt: 'preview-build'
    }))
    expect(loadColabSettings()).toEqual(custom)
    expect(saveColabSettings({ ...custom, maxSimultaneousJobs: 2, parallelSignedInAt: 'preview-build' })).toEqual(custom)
  })

  it('saves and loads settings', () => {
    expect(saveColabSettings(custom)).toEqual(custom)
    expect(loadColabSettings()).toEqual(custom)
    saveColabSettings({ ...custom, trainingLocation: 'both' })
    expect(loadColabSettings().trainingLocation).toBe('both')
  })

  it('range-checks what it saves', () => {
    const saved = saveColabSettings({ ...custom, keepWarmMinutes: 9999, maxQueueWaitMinutes: -5, preferredGpu: '  ', enabled: 'yes' })

    expect(saved).toMatchObject({ keepWarmMinutes: 120, maxQueueWaitMinutes: 0, preferredGpu: 'auto', enabled: false })
    expect(loadColabSettings()).toEqual(saved)
  })

  it('repairs invalid values found on disk', () => {
    writeFileSync(join(harness.userData, 'colab-settings.json'), JSON.stringify({ enabled: true, keepWarmMinutes: 'long', releaseOnQuit: null }), 'utf-8')

    expect(loadColabSettings()).toEqual({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    expect(saveColabSettings({ enabled: false, trainingLocation: 'last-used' })).toEqual(DEFAULT_COLAB_SETTINGS)
    expect(saveColabSettings({ enabled: true, defaultTrainingTarget: 'colab' }).trainingLocation).toBe('local')
  })

  it('recovers from the backup when the file is damaged', () => {
    saveColabSettings(custom)
    saveColabSettings({ ...custom, keepWarmMinutes: 30 })
    writeFileSync(join(harness.userData, 'colab-settings.json'), '{broken', 'utf-8')

    expect(loadColabSettings()).toEqual(custom)
  })

  it('falls back to the defaults when neither file can be read', () => {
    writeFileSync(join(harness.userData, 'colab-settings.json'), '{broken', 'utf-8')

    expect(loadColabSettings()).toEqual(DEFAULT_COLAB_SETTINGS)
  })

  it('keeps the token file inside userData', () => {
    expect(getColabTokenFilePath()).toBe(join(harness.userData, 'colab-auth.json'))
  })
})

describe('Colab session state store', () => {
  it('round-trips the text exactly as written and clears it', () => {
    const store = createColabStateStore()
    expect(store.load()).toBeNull()

    store.save('{"runtimeId":"abc"}')
    expect(store.load()).toBe('{"runtimeId":"abc"}')
    expect(readFileSync(join(harness.userData, 'colab-session-state.json'), 'utf-8')).toBe('{"runtimeId":"abc"}')

    store.clear()
    expect(store.load()).toBeNull()
    expect(existsSync(join(harness.userData, 'colab-session-state.json'))).toBe(false)
  })
})
