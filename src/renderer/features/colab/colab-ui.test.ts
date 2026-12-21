import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { defaultJobSpec, type JobRuntimeState } from '../../../shared/training'
import { DEFAULT_COLAB_SETTINGS, createIdleColabStatus, type ColabAuthState, type ColabSessionStatus } from '../../state/colab-api'
import { ColabJobStatusView } from './ColabJobStatus'
import { getColabDiagnosticRows, hasNoUsableLocalGpu } from './colab-diagnostics'
import { buildGpuChoices, formatNextRetry, getColabAvailability, getColabDiagnosticSummary, getUnitRateHint } from './colab-presentation'
import { needsFreeTierNotice } from './free-tier-notice'
import { getJobColabView, runtimeLocation } from './job-colab-view'
import { getDisplayState, getStatusSentence } from '../jobs/job-helpers'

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

  it('marks ineligible and missing GPUs', () => {
    const choices = buildGpuChoices([{ id: 'a100', label: 'A100', computeUnitsPerHour: null, eligible: false }], 'gone', 'free')
    expect(choices.map((choice) => choice.disabled)).toEqual([false, true, true])
  })

  it('counts down and then says it is trying', () => {
    expect(formatNextRetry(new Date(now).toISOString(), now)).toBe('Trying again now')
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
    expect(needsFreeTierNotice('colab', { status: 'signed-in', account: { email: null, tier: 'unknown', signedInAt: '' } })).toBe(true)
    expect(needsFreeTierNotice('colab', { status: 'signed-in', account: { email: null, tier: 'pro', signedInAt: '' } })).toBe(false)
    stub('true')
    expect(needsFreeTierNotice('colab', signedIn)).toBe(false)
    vi.unstubAllGlobals()
  })

  it('gives paid accounts the hourly rate of the GPU that will be asked for', () => {
    const options = [
      { id: 'l4', label: 'L4', computeUnitsPerHour: 2.73, eligible: true },
      { id: 't4', label: 'T4', computeUnitsPerHour: 1.32, eligible: true }
    ]
    options.unshift({ id: 'auto', label: 'Automatic', computeUnitsPerHour: 2.73, eligible: true })
    expect(buildGpuChoices(options, 'auto', 'pro').map(choice => choice.label)).toEqual(['Automatic (recommended)', 'L4 - 2.73 units/hour', 'T4 - 1.32 units/hour'])
    expect(getUnitRateHint(options, 'auto', 'pro')).toBe('L4: ~2.73 compute units/hour · If unavailable, T4: ~1.32 compute units/hour')
    expect(getUnitRateHint(options, 't4', 'pro')).toBe('T4: ~1.32 compute units/hour')
    expect(getUnitRateHint(options, 'auto', 'pro', 'T4')).toMatch(/^In use: T4: ~1.32/)
    expect(getUnitRateHint(options, 'auto', 'free')).toBeNull()
  })
})

describe('queued Colab runs and fallbacks', () => {
  const recorded = { waitingForGpu: false, phase: 'training', message: 'Training on a Google GPU.', nextRetryAt: null, attempt: 0, guidance: null, gpu: 'T4', reconnectCount: 0, restartCount: 0 }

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
