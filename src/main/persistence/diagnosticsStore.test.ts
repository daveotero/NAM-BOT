import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({ userData: '', appVersion: '1.0.0' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => harness.userData,
    getVersion: () => harness.appVersion
  }
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { defaultSettings, type AppSettings, type BackendValidationSummary, type NamVersionInfo } from '../types'

type DiagnosticsStore = typeof import('./diagnosticsStore')

const check = { ok: true, code: 'ok', title: 'Check', message: 'ok' }
const validation: BackendValidationSummary = {
  checkedAt: '2026-12-01T10:00:00.000Z', overallOk: true, condaReachable: check, environmentReachable: check,
  pythonReachable: check, namInstalled: check, namFullAvailable: check
}
const namVersionInfo: NamVersionInfo = {
  installedVersion: '0.13.0', latestVersion: '0.13.0', isUpToDate: true, latestReleaseUrl: null,
  publishedAt: null, checkStatus: 'ok', checkedAt: '2026-12-01T10:00:00.000Z'
}

// The store reads app.getPath when it loads, so each test gets a fresh copy.
async function loadStore(): Promise<DiagnosticsStore> {
  vi.resetModules()
  return await import('./diagnosticsStore')
}

beforeEach(() => {
  harness.userData = join(tmpdir(), `nam-bot-diagnostics-${process.pid}-${Date.now()}`)
  harness.appVersion = '1.0.0'
  mkdirSync(harness.userData, { recursive: true })
})

afterEach(() => {
  rmSync(harness.userData, { recursive: true, force: true })
})

describe('saved diagnostics', () => {
  it('returns nothing before any check has run', async () => {
    const store = await loadStore()
    expect(store.loadSavedDiagnostics(defaultSettings)).toEqual(store.createEmptySavedDiagnostics())
  })

  it('keeps each check result for the settings it ran with', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, 'validation', validation)
    store.saveDiagnosticResult(defaultSettings, 'namVersionInfo', namVersionInfo)

    const reloaded = await loadStore()
    expect(reloaded.loadSavedDiagnostics(defaultSettings)).toEqual({
      validation,
      acceleratorDiagnostics: null,
      trainingLaunchDiagnostics: null,
      namVersionInfo
    })
  })

  it('hides results from another environment or workspace', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, 'validation', validation)

    const otherEnvironment: AppSettings = { ...defaultSettings, environmentName: 'other-env' }
    const otherWorkspace: AppSettings = { ...defaultSettings, defaultWorkspaceRoot: join(harness.userData, 'elsewhere') }
    expect(store.loadSavedDiagnostics(otherEnvironment).validation).toBeNull()
    expect(store.loadSavedDiagnostics(otherWorkspace).validation).toBeNull()
  })

  it('starts over when a check runs for different settings', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, 'validation', validation)
    const otherEnvironment: AppSettings = { ...defaultSettings, environmentName: 'other-env' }
    store.saveDiagnosticResult(otherEnvironment, 'namVersionInfo', namVersionInfo)

    expect(store.loadSavedDiagnostics(otherEnvironment)).toMatchObject({ validation: null, namVersionInfo })
    expect(store.loadSavedDiagnostics(defaultSettings).validation).toBeNull()
  })

  it('discards results saved by another app version', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, 'validation', validation)

    harness.appVersion = '1.1.0'
    expect(store.loadSavedDiagnostics(defaultSettings).validation).toBeNull()
  })

  it('treats a damaged file as no saved results', async () => {
    writeFileSync(join(harness.userData, 'diagnostics-cache.json'), '{ not json')
    const store = await loadStore()
    expect(store.loadSavedDiagnostics(defaultSettings)).toEqual(store.createEmptySavedDiagnostics())

    store.saveDiagnosticResult(defaultSettings, 'validation', validation)
    expect(store.loadSavedDiagnostics(defaultSettings).validation).toEqual(validation)
  })
})
