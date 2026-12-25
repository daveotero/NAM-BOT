import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { defaultJobSpec, type JobRuntimeState } from '../../../shared/training'
import { DEFAULT_COLAB_SETTINGS, createIdleColabStatus, type ColabAuthState, type ColabSessionStatus } from '../../state/colab-api'
import { ColabJobStatusView } from './ColabJobStatus'
import { getColabDiagnosticRows, hasNoUsableLocalGpu } from './colab-diagnostics'
import { buildGpuChoices, formatNextRetry, getColabAvailability, getColabDiagnosticSummary, getColabStatusDetail, getUnitRateHint, pendingLimitNotice, queueUsageNotice } from './colab-presentation'
import { needsFreeTierNotice } from './free-tier-notice'
import { getJobColabView, runtimeLocation } from './job-colab-view'
import { assignedGpus, combinedRate } from './colab-sessions'
import { getCollapsedSummaryItems, getDisplayState, getStatusSentence } from '../jobs/job-helpers'

(globalThis as unknown as { React: typeof React }).React = React

const now = Date.parse('2026-12-10T12:00:00.000Z')
const signedIn: ColabAuthState = { status: 'signed-in', account: { email: 'player@example.com', tier: 'free', signedInAt: '' } }
const enabled = { ...DEFAULT_COLAB_SETTINGS, enabled: true }

function buildRuntime(overrides: Partial<JobRuntimeState> = {}): JobRuntimeState {
  return {
    jobId: 'job-1',
    jobName: 'Amp',
    status: 'queued',
    pid: null,
    frozenJob: { ...defaultJobSpec, id: 'job-1', name: 'Amp', createdAt: '', updatedAt: '', trainingTarget: 'colab' },
    userMessages: [],
    ...overrides
  }
}

const waiting: ColabSessionStatus = {
  ...createIdleColabStatus(),
  phase: 'waiting-for-capacity',
  jobId: 'job-1',
  attempt: 3,
  nextRetryAt: new Date(now + 14 * 60_000 + 5000).toISOString(),
  guidance: { code: 'quota-exhausted', severity: 'warning', title: 'Free GPUs are busy', body: 'NAM-BOT will try again.' }
}

describe('Colab job status', () => {
  it('matches live GPUs and reconnects by job ID, including two GPUs of the same type', () => {
    const a: ColabSessionStatus = { ...waiting, phase: 'training', runtime: { id: 'gpu-a', gpu: 'L4', startedAt: '' }, guidance: null }
    const b: ColabSessionStatus = { ...a, jobId: 'job-2', phase: 'reconnecting',
      runtime: { id: 'gpu-b', gpu: 'T4', startedAt: '' }, reconnectCount: 2 }
    const status = { ...a, sessions: [a, b] }
    const job = buildRuntime({ status: 'running', jobId: 'job-2' })
    expect(getJobColabView(job, status)).toMatchObject({ gpu: 'T4', live: { phase: 'reconnecting', reconnectCount: 2 } })
    expect(runtimeLocation(job, status, true)).toBe('Colab T4')
    expect(getJobColabView(buildRuntime({ jobId: 'job-3' }), status)?.live).toBeNull()
    const input = { available: true, settings: enabled, status, authState: signedIn }
    expect(getColabDiagnosticSummary(input).detail).toBe('Free · L4 + T4')
    expect(getColabDiagnosticRows(input).slice(-2).map(row => row.detail)).toEqual(['GPU: L4', 'GPU: T4'])
    const options = [{ id: 'L4', label: 'L4', computeUnitsPerHour: 2.73, eligible: true }]
    expect(combinedRate(options, assignedGpus(status))).toContain('combined rate unknown')
    expect(combinedRate(options, ['L4', 'L4'])).toContain('5.46 compute units/hour total')
  })

  it('shows nothing for a local job', () => {
    const runtime = buildRuntime()
    runtime.frozenJob.trainingTarget = 'local'
    expect(getJobColabView(runtime, waiting)).toBeNull()
  })

  it('shows the countdown, attempt and guidance while waiting for a GPU', () => {
    const view = getJobColabView(buildRuntime(), waiting)
    if (!view) throw new Error('expected a Colab view')
    const html = renderToStaticMarkup(React.createElement(ColabJobStatusView, { view, nowMs: now }))
    expect(html).toContain('Waiting for a GPU')
    expect(html).toContain('Next try in 14:05')
    expect(html).toContain('Attempt 3')
    expect(html).toContain('Free GPUs are busy')
  })

  it('shows no live state once a run finished, and says when it fell back', () => {
    const view = getJobColabView(buildRuntime({
      status: 'succeeded',
      trainingTarget: 'local',
      colab: { waitingForGpu: false, phase: 'training', message: null, nextRetryAt: null, attempt: 0, guidance: null, gpu: null, reconnectCount: 0, restartCount: 0, fallback: { at: '', reason: 'No GPU in time.' } }
    }), createIdleColabStatus())
    expect(view).toMatchObject({ live: null, fallback: { headline: 'Trained on this computer instead', reason: 'No GPU in time.' } })
  })
})

describe('Colab presentation', () => {
  it('says why Colab cannot be chosen', () => {
    expect(getColabAvailability({ available: true, authState: { status: 'signed-out' }, settings: enabled }).fix).toBe('sign-in')
    expect(getColabAvailability({ available: true, authState: signedIn, settings: DEFAULT_COLAB_SETTINGS }).fix).toBe('enable')
    expect(getColabAvailability({ available: true, authState: signedIn, settings: enabled }).usable).toBe(true)
  })

  it('lists only GPUs the account can request, without guessing cost or capacity', () => {
    const options = [
      { id: 'auto', label: 'Automatic', computeUnitsPerHour: null, eligible: true },
      { id: 'T4', label: 'T4', computeUnitsPerHour: null, eligible: true },
      { id: 'A100', label: 'A100', computeUnitsPerHour: null, eligible: false }
    ]
    const labels = (preferred: string): string[] => buildGpuChoices(options, preferred).map(choice => choice.label)
    expect(labels('auto')).toEqual(['Automatic (recommended)', 'T4'])
    expect(labels('A100')).toEqual(['Automatic (recommended)', 'T4', 'A100 (not offered to this account)'])
    expect(buildGpuChoices(options, 'gone').at(-1)).toEqual({ value: 'gone', label: 'gone (not offered to this account)', disabled: true })
    expect(buildGpuChoices([], 'T4').at(-1)).toEqual({ value: 'T4', label: 'T4', disabled: true })
  })

  it('counts down and then says it is trying', () => {
    expect(formatNextRetry(new Date(now).toISOString(), now)).toBe('Trying again now')
  })

  it('avoids repeating GPU names and preserves setup and recovery details', () => {
    expect(getColabStatusDetail('starting-runtime', 'Colab assigned a A100 GPU; starting it.', 'A100')).toBeNull()
    expect(getColabStatusDetail('starting-runtime', 'Using the ready L4 GPU.', 'L4')).toContain('Reusing')
    expect(getColabStatusDetail('training', 'Training on the Colab A100 GPU.')).toBeNull()
    expect(getColabStatusDetail('training', 'Training on the Colab A100 GPU resumed.')).toContain('resumed')
    expect(getColabStatusDetail('preparing', 'Uploading capture.wav to Colab: 50%')).toContain('50%')
  })

  it('reports Colab in diagnostics', () => {
    const base = { available: true, settings: enabled, status: createIdleColabStatus() }
    expect(getColabDiagnosticSummary({ ...base, authState: { status: 'signed-out' } })).toMatchObject({ label: 'Not connected', status: 'skip' })
    const status: ColabSessionStatus = { ...base.status, phase: 'training', jobId: 'job-1', runtime: { gpu: 'T4', id: 'fake', startedAt: '' } }
    expect(getColabDiagnosticSummary({ ...base, authState: signedIn, status })).toMatchObject({ label: 'Training', detail: 'Free · T4' })
    expect(runtimeLocation(buildRuntime({ status: 'running' }), status)).toBe('Google Colab T4')
    expect(runtimeLocation(buildRuntime({ status: 'running', trainingTarget: 'local' }), status)).toBe('This computer')
    expect(getColabDiagnosticRows({ ...base, authState: { status: 'signed-out' } })).toHaveLength(1)
    expect(getColabDiagnosticRows({ ...base, authState: signedIn }).map((row) => row.title)).toEqual(['Sign-in', 'Plan', 'Colab training'])
    expect(getColabDiagnosticRows({ ...base, authState: { status: 'error', message: 'Expired', needsReauth: true } })[0].status).toBe('fail')
    expect(getColabDiagnosticRows({ ...base, available: false, authState: signedIn })[0].status).toBe('skip')
    expect(hasNoUsableLocalGpu(null)).toBe(false)
  })
})

describe('free-tier notice and unit rates', () => {

  const stub = (value: string | null): void => { vi.stubGlobal('window', { localStorage: { getItem: () => value } }) }

  it('asks once, only for a free account queueing a Colab job', () => {
    stub(null)
    expect(needsFreeTierNotice('colab', signedIn)).toBe(true)
    expect(needsFreeTierNotice('both', signedIn)).toBe(true)
    expect(needsFreeTierNotice('local', signedIn)).toBe(false)
    expect(needsFreeTierNotice('colab', { status: 'signed-out' })).toBe(false)
    expect(needsFreeTierNotice('colab', { status: 'signed-in', account: { email: null, tier: 'unknown', signedInAt: '' } })).toBe(false)
    expect(needsFreeTierNotice('colab', { status: 'signed-in', account: { email: null, tier: 'pro', signedInAt: '' } })).toBe(false)
    stub('true')
    expect(needsFreeTierNotice('colab', signedIn)).toBe(false)
    vi.unstubAllGlobals()
  })

  it('discloses pending paid reactivation and separates current costs from possible extra GPUs', () => {
    const settings = { ...enabled, maxSimultaneousJobs: 2, parallelSignedInAt: 'same' } as const
    const auth: ColabAuthState = { status: 'signed-in', account: { email: 'paid@example.test', tier: 'unknown', signedInAt: 'same' } }
    const status = createIdleColabStatus()
    expect(queueUsageNotice(settings, auth, status, [])).toContain('Saved: 2. Limited to 1')
    expect(queueUsageNotice(settings, auth, status, [])).not.toMatch(/free/i)
    auth.account.tier = 'pro'
    expect(pendingLimitNotice(settings, auth)).toBeNull()
    expect(pendingLimitNotice({ ...settings, parallelSignedInAt: 'earlier' }, auth)).toContain('opt in again')
    const gpu = (id: string, model: string): ColabSessionStatus => ({ ...createIdleColabStatus(), runtime: { id, gpu: model, startedAt: '' } })
    const options = [
      { id: 'L4', label: 'L4', computeUnitsPerHour: 2.73, eligible: true },
      { id: 'T4', label: 'T4', computeUnitsPerHour: 1.32, eligible: true },
      { id: 'X', label: 'X', computeUnitsPerHour: null, eligible: true }
    ]
    status.sessions = [gpu('a', 'L4')]
    expect(queueUsageNotice(settings, auth, status, options)).toContain('2.73 compute units/hour total. Possible additional GPU:')
    for (const [model, expected] of [['T4', '~4.05 compute units/hour total'], ['L4', '~5.46 compute units/hour total'], ['X', 'combined rate unknown'], ['missing', 'combined rate unknown']]) {
      status.sessions = [gpu('a', 'L4'), gpu('b', model)]
      expect(queueUsageNotice(settings, auth, status, options)).toBe(`In use: L4 + ${model}: ${expected}.`)
      expect(queueUsageNotice(enabled, auth, status, options)).toContain(expected)
    }
  })

  it('gives paid accounts the hourly rate of the GPU that will be asked for', () => {
    const options = [
      { id: 'l4', label: 'L4', computeUnitsPerHour: 2.73, eligible: true },
      { id: 't4', label: 'T4', computeUnitsPerHour: 1.32, eligible: true }
    ]
    options.unshift({ id: 'auto', label: 'Automatic', computeUnitsPerHour: 2.73, eligible: true })
    expect(buildGpuChoices(options, 'auto').map(choice => choice.label)).toEqual(['Automatic (recommended)', 'L4 - 2.73 units/hour', 'T4 - 1.32 units/hour'])
    expect(getUnitRateHint(options, 'auto', 'pro')).toBe('L4: ~2.73 compute units/hour · If unavailable, T4: ~1.32 compute units/hour')
    expect(getUnitRateHint(options, 't4', 'pro')).toBe('T4: ~1.32 compute units/hour')
    expect(getUnitRateHint(options, 'auto', 'pro', 'T4')).toMatch(/^In use: T4: ~1.32/)
    expect(getUnitRateHint(options, 'auto', 'free')).toBeNull()
  })
})

describe('queued Colab runs and fallbacks', () => {
  const recorded = { waitingForGpu: false, phase: 'training', message: 'Training on a Google GPU.', nextRetryAt: null, attempt: 0, guidance: null, gpu: 'T4', reconnectCount: 0, restartCount: 0 }

  it.each([null, 'Training on the Colab T4 GPU.', 'Training on a Google GPU.', 'Training on Colab'])(
    'keeps routine training compact for %s', (message: string | null) => {
      const runtime = buildRuntime({ status: 'running', colab: { ...recorded, message,
        guidance: { severity: 'info', code: 'units-unknown', title: 'Compute units are not shown here', body: 'Old plan note' } } })
      const view = getJobColabView(runtime, createIdleColabStatus())
      if (!view) throw new Error('expected a Colab view')
      const html = renderToStaticMarkup(React.createElement(ColabJobStatusView, { view, nowMs: now, location: 'Google Colab T4' }))
      expect(html).not.toMatch(/colab-status-message|colab-guidance|Old plan note/)
      expect(html).toContain('About compute unit balance')
      expect(html).toContain('Check in Colab')
    })

  it('keeps non-routine training details, free-tier help, warnings and one preparing device label', () => {
    const runtime = buildRuntime({ status: 'preparing', colab: { ...recorded, message: 'Training on Colab resumed at epoch 12.',
      guidance: { severity: 'info', code: 'free-tier-tips', title: 'Free GPUs', body: 'Old free note' } } })
    expect(getCollapsedSummaryItems(runtime, 'Standard', now).map(item => item.label)).toEqual(['Preset', 'Epochs'])
    const view = getJobColabView(runtime, createIdleColabStatus())
    if (!view?.live?.guidance) throw new Error('expected a Colab view with guidance')
    const render = (): string => renderToStaticMarkup(React.createElement(ColabJobStatusView, { view, nowMs: now }))
    expect(render()).toContain('resumed at epoch 12')
    expect(render()).toContain('interrupt free sessions')
    expect(render()).not.toContain('Old free note')
    view.live.guidance.severity = 'warning'
    expect(render()).toContain('colab-guidance-warning')
  })

  it('shows an interrupted run as reconnecting, not as training or an error', () => {
    const runtime = buildRuntime({ errorCategory: 'colab_resume_pending', colab: { ...recorded, resumePending: true } })
    expect(getStatusSentence(runtime)).toBe('Waiting to reconnect to Google Colab')
    expect(getDisplayState(runtime)).toBe('Queued')
    expect(getJobColabView(runtime, createIdleColabStatus())?.live).toMatchObject({ phase: 'reconnecting', attempt: 0 })
  })

  it('shows a run waiting for a GPU as waiting, even if the session reports an error phase', () => {
    const runtime = buildRuntime({ errorCategory: 'colab_waiting_for_gpu' })
    expect(getStatusSentence(runtime)).toBe('Waiting for a Google GPU')
    expect(getJobColabView(runtime, { ...waiting, phase: 'error' })?.live?.phase).toBe('waiting-for-capacity')
  })

  it('says a fallback run is training on this computer', () => {
    const runtime = buildRuntime({ status: 'running', trainingTarget: 'local', colab: { ...recorded, fallback: { at: '', reason: 'No GPU in time.' } } })
    expect(getJobColabView(runtime, createIdleColabStatus())?.fallback?.headline).toBe('Training on this computer instead')
  })

  it('renders the title and body of a guidance code it does not know', () => {
    const guidance: NonNullable<NonNullable<JobRuntimeState['colab']>['guidance']> = { code: 'something-new', severity: 'error', title: 'Account blocked', body: 'Google blocked this account.' }
    const view = getJobColabView(buildRuntime({ status: 'preparing', colab: { ...recorded, guidance } }), createIdleColabStatus())
    if (!view) throw new Error('expected a Colab view')
    const html = renderToStaticMarkup(React.createElement(ColabJobStatusView, { view, nowMs: now }))
    expect(html).toContain('Account blocked')
    expect(html).toContain('Google blocked this account.')
  })
})
