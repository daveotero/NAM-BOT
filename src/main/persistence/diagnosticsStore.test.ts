import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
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

import {
  defaultSettings,
  type AcceleratorDiagnosticsSummary,
  type AppSettings,
  type BackendValidationSummary,
  type NamVersionInfo,
  type TrainingLaunchDiagnosticsSummary
} from '../types'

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
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'validation', validation)
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'namVersionInfo', namVersionInfo)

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
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'validation', validation)

    const otherEnvironment: AppSettings = { ...defaultSettings, environmentName: 'other-env' }
    const otherWorkspace: AppSettings = { ...defaultSettings, defaultWorkspaceRoot: join(harness.userData, 'elsewhere') }
    expect(store.loadSavedDiagnostics(otherEnvironment).validation).toBeNull()
    expect(store.loadSavedDiagnostics(otherWorkspace).validation).toBeNull()
  })

  it('starts over when a check runs for different settings', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'validation', validation)
    const otherEnvironment: AppSettings = { ...defaultSettings, environmentName: 'other-env' }
    store.saveDiagnosticResult(otherEnvironment, otherEnvironment, 'namVersionInfo', namVersionInfo)

    expect(store.loadSavedDiagnostics(otherEnvironment)).toMatchObject({ validation: null, namVersionInfo })
    expect(store.loadSavedDiagnostics(defaultSettings).validation).toBeNull()
  })

  it('discards results saved by another app version', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'validation', validation)

    harness.appVersion = '1.1.0'
    expect(store.loadSavedDiagnostics(defaultSettings).validation).toBeNull()
  })

  it('treats a damaged file as no saved results', async () => {
    writeFileSync(join(harness.userData, 'diagnostics-cache.json'), '{ not json')
    const store = await loadStore()
    expect(store.loadSavedDiagnostics(defaultSettings)).toEqual(store.createEmptySavedDiagnostics())

    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'validation', validation)
    expect(store.loadSavedDiagnostics(defaultSettings).validation).toEqual(validation)
  })

  it('ignores a check that finishes after the settings changed and keeps the newer results', async () => {
    const store = await loadStore()
    const current: AppSettings = { ...defaultSettings, environmentName: 'other-env' }
    store.saveDiagnosticResult(current, current, 'namVersionInfo', namVersionInfo)

    // A slow check that started under the old settings finishes now.
    store.saveDiagnosticResult(defaultSettings, current, 'validation', validation)

    const reloaded = await loadStore()
    expect(reloaded.loadSavedDiagnostics(current)).toEqual({
      validation: null,
      acceleratorDiagnostics: null,
      trainingLaunchDiagnostics: null,
      namVersionInfo
    })
    expect(reloaded.loadSavedDiagnostics(defaultSettings).validation).toBeNull()
  })

  it('loads malformed entries as not checked and keeps the valid ones', async () => {
    const store = await loadStore()
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'namVersionInfo', namVersionInfo)
    const path = join(harness.userData, 'diagnostics-cache.json')
    const saved: unknown = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({
      ...(typeof saved === 'object' && saved !== null ? saved : {}),
      validation: {},
      acceleratorDiagnostics: { checkedAt: '2026-12-01T10:00:00.000Z', status: 'ready' },
      trainingLaunchDiagnostics: { status: 'ready', checks: [{}] }
    }))

    const reloaded = await loadStore()
    expect(reloaded.loadSavedDiagnostics(defaultSettings)).toEqual({
      validation: null,
      acceleratorDiagnostics: null,
      trainingLaunchDiagnostics: null,
      namVersionInfo
    })

    writeFileSync(path, JSON.stringify({ ...(typeof saved === 'object' && saved !== null ? saved : {}), namVersionInfo: { checkStatus: 'ok' } }))
    expect((await loadStore()).loadSavedDiagnostics(defaultSettings).namVersionInfo).toBeNull()
  })

  it('loads complete accelerator and training launch results', async () => {
    const store = await loadStore()
    const accelerator: AcceleratorDiagnosticsSummary = {
      checkedAt: '2026-12-01T10:00:00.000Z', status: 'ready', issue: 'cuda_ready', headline: 'Ready', detail: 'CUDA',
      pythonVersion: '3.11', pythonExecutable: null, pythonPlatform: null, torchImportOk: true, torchVersion: '2.5',
      torchCudaVersion: '12.4', hipVersion: null, namVersion: '0.13.0', lightningPackage: null, lightningVersion: null,
      cudaAvailable: true, cudaDeviceCount: 1, deviceName: 'GPU', mpsAvailable: null, namImportOk: true,
      lightningImportOk: true, lightningCudaAvailable: true, hostNvidiaSmiAvailable: true, hostNvidiaGpuName: null,
      hostDriverVersion: null, errors: []
    }
    const launch: TrainingLaunchDiagnosticsSummary = {
      checkedAt: '2026-12-01T10:00:00.000Z', status: 'ready', issue: 'ready', headline: 'Ready', detail: 'ok',
      workspaceRoot: null, workspacePath: null, appExecutablePath: null, processArch: 'x64', nodePtyHelperPath: null,
      nodePtyHelperExists: null, nodePtyHelperExecutable: null, nodePtyHelperMode: null, nodePtyHelperError: null,
      checks: [{ status: 'pass', code: 'ok', title: 'Check', message: 'ok' }], errors: []
    }
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'acceleratorDiagnostics', accelerator)
    store.saveDiagnosticResult(defaultSettings, defaultSettings, 'trainingLaunchDiagnostics', launch)

    const loaded = (await loadStore()).loadSavedDiagnostics(defaultSettings)
    expect(loaded.acceleratorDiagnostics).toEqual(accelerator)
    expect(loaded.trainingLaunchDiagnostics).toEqual(launch)
  })
})
