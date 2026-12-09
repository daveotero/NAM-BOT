import { afterEach, describe, expect, it, vi } from 'vitest'

import { shouldRunDiagnosticCheck, useAppStore, type AppSettings, type BackendValidationSummary } from './store'
import { buildBackendSettingsKey } from '../../shared/backend-settings'

const initialState = useAppStore.getState()
afterEach(() => {
  useAppStore.setState(initialState, true)
  vi.unstubAllGlobals()
})

describe('settings diagnostic invalidation', () => {
  const settings: AppSettings = { condaExecutablePath: 'conda', backendMode: 'conda-name', environmentName: 'nam', environmentPrefixPath: null, defaultOutputRoot: null, defaultWorkspaceRoot: null, defaultPresetId: 'a2-packed-wavenet', autoOpenResultsFolder: false, notificationsEnabled: true, defaultAuthorName: '', defaultAuthorUrl: '' }
  const check = { ok: true, code: 'ok', title: 'Ready', message: 'Ready' }
  const validation: BackendValidationSummary = { settingsKey: buildBackendSettingsKey(settings), checkedAt: '2026-09-21', overallOk: true, condaReachable: check, environmentReachable: check, pythonReachable: check, namInstalled: check, namFullAvailable: check }

  it.each<Partial<AppSettings>>([
    { notificationsEnabled: false }, { autoOpenResultsFolder: true },
    { defaultPresetId: 'wavenet-lite' }, { defaultAuthorName: 'Studio' },
    { defaultAuthorUrl: 'https://example.com' }, { defaultOutputRoot: 'C:/models' }
  ])('preserves diagnostic results and errors for preference changes: %j', async (change) => {
    vi.stubGlobal('window', { namBot: { settings: { save: vi.fn(async (value: AppSettings) => value) } } })
    useAppStore.setState({ settings, settingsRevision: 4, validation, acceleratorDiagnosticsError: 'probe failed', trainingLaunchDiagnosticsError: 'launch failed', namVersionInfoError: 'offline' })
    await useAppStore.getState().saveSettings({ ...settings, ...change })
    expect(useAppStore.getState()).toMatchObject({ settings: { ...settings, ...change }, settingsRevision: 4, validation, acceleratorDiagnosticsError: 'probe failed', trainingLaunchDiagnosticsError: 'launch failed', namVersionInfoError: 'offline' })
  })

  it.each<Partial<AppSettings>>([
    { condaExecutablePath: 'other-conda' }, { environmentName: 'other' },
    { backendMode: 'conda-prefix', environmentPrefixPath: 'C:/env' },
    { defaultWorkspaceRoot: 'C:/workspace' }
  ])('invalidates diagnostics when their inputs change: %j', async (change) => {
    vi.stubGlobal('window', { namBot: { settings: { save: vi.fn(async (value: AppSettings) => value) } } })
    useAppStore.setState({ settings, settingsRevision: 4, validation, acceleratorDiagnosticsError: 'probe failed', trainingLaunchDiagnosticsError: 'launch failed', namVersionInfoError: 'offline' })
    await useAppStore.getState().saveSettings({ ...settings, ...change })
    expect(useAppStore.getState()).toMatchObject({ settingsRevision: 5, validation: null, acceleratorDiagnostics: null, trainingLaunchDiagnostics: null, namVersionInfo: null, acceleratorDiagnosticsError: null, trainingLaunchDiagnosticsError: null, namVersionInfoError: null })
  })
})

describe('diagnostic auto-loading', () => {
  it('rejects broadcast results from a previously selected environment', () => {
    const settings: AppSettings = { condaExecutablePath: 'conda', backendMode: 'conda-name', environmentName: 'new-environment', environmentPrefixPath: null, defaultOutputRoot: null, defaultWorkspaceRoot: null, defaultPresetId: 'a2-packed-wavenet', autoOpenResultsFolder: false, notificationsEnabled: true, defaultAuthorName: '', defaultAuthorUrl: '' }
    const check = { ok: true, code: 'ok', title: 'Ready', message: 'Ready' }
    const result: BackendValidationSummary = { settingsKey: buildBackendSettingsKey({ ...settings, environmentName: 'old-environment' }), checkedAt: new Date().toISOString(), overallOk: true, condaReachable: check, environmentReachable: check, pythonReachable: check, namInstalled: check, namFullAvailable: check }
    useAppStore.setState({ settings, validation: null, isSettingsSaving: false })
    useAppStore.getState().setValidation(result)
    expect(useAppStore.getState().validation).toBeNull()
    useAppStore.getState().setValidation({ ...result, settingsKey: buildBackendSettingsKey(settings) })
    expect(useAppStore.getState().validation?.overallOk).toBe(true)
  })
  it('runs a check that has not run this session', () => {
    expect(shouldRunDiagnosticCheck(false, false, null)).toBe(true)
  })

  it('does not repeat a check that already ran this session', () => {
    expect(shouldRunDiagnosticCheck(true, false, null)).toBe(false)
  })

  it('does not automatically retry a failed resource', () => {
    expect(shouldRunDiagnosticCheck(false, false, 'probe failed')).toBe(false)
  })

  it('does not overlap an in-flight request', () => {
    expect(shouldRunDiagnosticCheck(false, true, null)).toBe(false)
  })
})

describe('saved diagnostics at launch', () => {
  const settings: AppSettings = { condaExecutablePath: 'conda', backendMode: 'conda-name', environmentName: 'nam', environmentPrefixPath: null, defaultOutputRoot: null, defaultWorkspaceRoot: null, defaultPresetId: 'a2-packed-wavenet', autoOpenResultsFolder: false, notificationsEnabled: true, defaultAuthorName: '', defaultAuthorUrl: '' }
  const check = { ok: true, code: 'ok', title: 'Ready', message: 'Ready' }
  const saved: BackendValidationSummary = { settingsKey: buildBackendSettingsKey(settings), checkedAt: '2026-12-01T10:00:00.000Z', overallOk: false, condaReachable: check, environmentReachable: check, pythonReachable: check, namInstalled: check, namFullAvailable: check }

  it('shows saved results without counting them as checked this session', async () => {
    vi.stubGlobal('window', { namBot: { settings: { getSavedDiagnostics: vi.fn(async () => ({ validation: saved, acceleratorDiagnostics: null, trainingLaunchDiagnostics: null, namVersionInfo: null })) } } })
    useAppStore.setState({ settings })

    await useAppStore.getState().loadSavedDiagnostics()

    expect(useAppStore.getState().validation).toEqual(saved)
    expect(useAppStore.getState().diagnosticsCheckedThisSession.validation).toBe(false)
  })

  it('keeps a result that was checked this session over a saved one', async () => {
    const fresh = { ...saved, overallOk: true, checkedAt: '2026-12-08T10:00:00.000Z' }
    vi.stubGlobal('window', { namBot: { settings: { getSavedDiagnostics: vi.fn(async () => ({ validation: saved, acceleratorDiagnostics: null, trainingLaunchDiagnostics: null, namVersionInfo: null })) } } })
    useAppStore.setState({ settings })
    useAppStore.getState().setValidation(fresh)

    await useAppStore.getState().loadSavedDiagnostics()

    expect(useAppStore.getState().validation).toEqual(fresh)
    expect(useAppStore.getState().diagnosticsCheckedThisSession.validation).toBe(true)
  })

  it('forgets which checks ran when the backend settings change', async () => {
    vi.stubGlobal('window', { namBot: { settings: { save: vi.fn(async (value: AppSettings) => value) } } })
    useAppStore.setState({ settings })
    useAppStore.getState().setValidation(saved)

    await useAppStore.getState().saveSettings({ ...settings, environmentName: 'other' })

    expect(useAppStore.getState().diagnosticsCheckedThisSession.validation).toBe(false)
  })
})
