import { describe, expect, it } from 'vitest'
import type { ColabGuidance } from '../types/colab'
import { ColabApiError, ColabRuntimeSpec } from './colab-api'
import { buildGpuOptions, maxSessionMs, parseTier, resolveGpuCandidates } from './gpu-options'
import {
  accountBlockedGuidance,
  capacityUnavailableGuidance,
  classifyColabError,
  freeTierTipsGuidance,
  gaveUpWaitingGuidance,
  networkOfflineGuidance,
  notSignedInGuidance,
  quotaExhaustedGuidance,
  reauthRequiredGuidance,
  reconnectingGuidance,
  runtimeLostForGoodGuidance,
  runtimeReclaimedGuidance,
  runtimesInUseGuidance,
  sessionLimitGuidance,
  trainingGuidance,
  unitsUnknownGuidance
} from './guidance'
import { installCell, latencyCell, LATENCY_PREFIX, parseCellMarker, parseLatencyOutput, resetJobCell } from './remote-cells'
import { DEFAULT_ENGINE_TIMINGS, effectiveKeepWarmMinutes, FREE_TIER_KEEP_WARM_MINUTES, nextCreateAllowedAt, refusalRetryDelayMs } from './session-policy'
import { completedEpochsOfCheckpoint, emptyState, parseState, remoteJobPaths, truncateEsrHistory } from './session-state'

const MINUTE = 60_000

function spec(accelerator: string, shape: ColabRuntimeSpec['key']['shape'] = 'SHAPE_STANDARD', eligible = true): ColabRuntimeSpec {
  return { key: { variant: 'VARIANT_GPU', accelerator, shape }, eligible }
}

describe('classifyColabError', () => {
  const operation = (message: string, code: number, reason: string | null = null): ColabApiError =>
    new ColabApiError(`Colab could not create the runtime: ${message}`, code, reason)

  it('sorts refusals by status code when the words do not say', () => {
    expect(classifyColabError(operation('precondition failed', 9))).toBe('capacity')
    expect(classifyColabError(operation('try later', 8))).toBe('rate-limit')
    expect(classifyColabError(new ColabApiError('Colab API POST v1beta/runtimes failed: nope [FAILED_PRECONDITION]', 400, null))).toBe('capacity')
    expect(classifyColabError(new ColabApiError('Colab API POST v1beta/runtimes failed: slow down [RESOURCE_EXHAUSTED]', 429, null))).toBe('rate-limit')
    expect(classifyColabError(new ColabApiError('Colab API POST v1beta/runtimes failed: slow down', 429, null))).toBe('rate-limit')
  })

  it('sorts refusals by their words and reasons', () => {
    expect(classifyColabError(operation('CreateAssignment: assign quota exhausted', 9, 'NO_RUNTIMES'))).toBe('quota')
    expect(classifyColabError(operation('generic::resource_exhausted: nothing free', 8, 'NO_RUNTIMES'))).toBe('capacity')
    expect(classifyColabError(operation('usage limit', 9, 'QUOTA_EXCEEDED_USAGE_TIME'))).toBe('quota')
    expect(classifyColabError(operation('limit reached', 9, 'TOO_MANY_ACTIVE_RUNTIMES'))).toBe('too-many')
    expect(classifyColabError(operation('You have too many active runtimes', 9))).toBe('too-many')
    expect(classifyColabError(operation('suspected abusive activity', 9, 'DENYLISTED'))).toBe('blocked')
    expect(classifyColabError(operation('The service is currently unavailable', 14))).toBe('capacity')
  })

  it('tells sign-in, missing runtimes, the network and everything else apart', () => {
    expect(classifyColabError(new ColabApiError('unauthenticated', 401, null))).toBe('auth')
    expect(classifyColabError(new ColabApiError('not found', 404, null))).toBe('not-found')
    expect(classifyColabError(new ColabApiError('boom', 500, null))).toBe('other')
    expect(classifyColabError(new TypeError('fetch failed'))).toBe('network')
    expect(classifyColabError(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }))).toBe('network')
    expect(classifyColabError(new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }))).toBe('network')
    expect(classifyColabError(new Error('Uploading x failed with HTTP 500'))).toBe('other')
  })
})

describe('session policy', () => {
  it('releases a free or unknown account at once and keeps a paid runtime warm', () => {
    expect(FREE_TIER_KEEP_WARM_MINUTES).toBe(0)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10 }, 'free')).toBe(0)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10 }, 'unknown')).toBe(0)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10 }, 'pro')).toBe(10)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 25 }, 'pro_plus')).toBe(25)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 0 }, 'pro')).toBe(0)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: -5 }, 'pro')).toBe(0)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: Number.NaN }, 'pro')).toBe(0)
    // With Colab training turned off no job can follow, so no plan keeps a GPU ready.
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10, enabled: false }, 'pro')).toBe(0)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10, enabled: true }, 'pro')).toBe(10)
  })

  it('can hand the choice back to free users with a one-line change', () => {
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10 }, 'free', null)).toBe(10)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 10 }, 'free', 3)).toBe(3)
    expect(effectiveKeepWarmMinutes({ keepWarmMinutes: 2 }, 'free', 3)).toBe(2)
  })

  it('never retries a refusal sooner than 15 minutes and doubles on a rate limit', () => {
    const timings = DEFAULT_ENGINE_TIMINGS
    for (const kind of ['quota', 'capacity', 'runtimes-in-use'] as const) {
      expect(refusalRetryDelayMs(kind, 1, timings)).toBe(15 * MINUTE)
      expect(refusalRetryDelayMs(kind, 7, timings)).toBe(15 * MINUTE)
    }
    expect([1, 2, 3, 4, 9].map((attempt) => refusalRetryDelayMs('rate-limit', attempt, timings) / MINUTE)).toEqual([15, 30, 60, 60, 60])
  })

  it('spaces runtime creations', () => {
    const timings = { createWindowMs: 15 * MINUTE, maxCreatesPerWindow: 3 }
    expect(nextCreateAllowedAt([], 1000, timings)).toBe(1000)
    expect(nextCreateAllowedAt([0, MINUTE], 2 * MINUTE, timings)).toBe(2 * MINUTE)
    expect(nextCreateAllowedAt([0, MINUTE, 2 * MINUTE], 3 * MINUTE, timings)).toBe(15 * MINUTE)
    expect(nextCreateAllowedAt([0, MINUTE, 2 * MINUTE], 16 * MINUTE, timings)).toBe(16 * MINUTE)
  })
})

describe('GPU options', () => {
  const paid = [spec('A100'), spec('L4'), spec('T4', 'SHAPE_HIGHMEM'), spec('T4'), spec('H100', 'SHAPE_STANDARD', false)]

  it('lists auto first and prices only what was measured', () => {
    const options = buildGpuOptions(paid, 'pro')
    expect(options.map((option) => option.id)).toEqual(['auto', 'T4', 'T4-highmem', 'L4', 'A100', 'H100'])
    expect(options[0]).toEqual({ id: 'auto', label: 'Automatic (recommended)', computeUnitsPerHour: 2.73, eligible: true })
    expect(options.find((option) => option.id === 'L4')?.computeUnitsPerHour).toBe(2.73)
    expect(options.find((option) => option.id === 'A100')?.computeUnitsPerHour).toBeNull()
    expect(options.find((option) => option.id === 'H100')?.eligible).toBe(false)
    expect(buildGpuOptions([spec('T4')], 'free').every((option) => option.computeUnitsPerHour === null)).toBe(true)
  })

  it('asks for the preferred GPU first and T4 as the fallback', () => {
    expect(resolveGpuCandidates(paid, 'auto').map(key => key.accelerator)).toEqual(['L4', 'T4'])
    expect(resolveGpuCandidates([spec('L4')], 'auto').map(key => key.accelerator)).toEqual(['L4'])
    expect(resolveGpuCandidates([spec('L4', 'SHAPE_STANDARD', false), spec('T4')], 'auto').map(key => key.accelerator)).toEqual(['T4'])
    expect(resolveGpuCandidates(paid, 'L4').map(key => key.accelerator)).toEqual(['L4', 'T4'])
    expect(resolveGpuCandidates(paid, 'T4').map(key => key.accelerator)).toEqual(['T4'])
    expect(resolveGpuCandidates(paid, 'T4-highmem').map(key => key.shape)).toEqual(['SHAPE_HIGHMEM', 'SHAPE_STANDARD'])
    expect(resolveGpuCandidates(paid, 'H100').map(key => key.accelerator)).toEqual(['L4', 'T4'])
    expect(resolveGpuCandidates([spec('T4', 'SHAPE_STANDARD', false), spec('A100'), spec('L4', 'SHAPE_HIGHMEM')], 'auto')).toEqual([])
  })

  it('reads the plan and its session limit', () => {
    expect(parseTier('SUBSCRIPTION_TIER_FREE')).toBe('free')
    expect(parseTier('SUBSCRIPTION_TIER_PRO')).toBe('pro')
    expect(parseTier('SUBSCRIPTION_TIER_PRO_PLUS')).toBe('pro_plus')
    expect(parseTier('SUBSCRIPTION_TIER_UNSPECIFIED')).toBe('unknown')
    expect(parseTier('SUBSCRIPTION_TIER_PROMOTIONAL')).toBe('unknown')
    expect(parseTier('SUBSCRIPTION_TIER_FREE_TRIAL')).toBe('unknown')
    expect(maxSessionMs('free') / 3_600_000).toBe(12)
    expect(maxSessionMs('unknown') / 3_600_000).toBe(12)
    // Google states 24 hours only for Pro+; Pro has no published number.
    expect(maxSessionMs('pro') / 3_600_000).toBe(12)
    expect(maxSessionMs('pro_plus') / 3_600_000).toBe(24)
  })
})

describe('guidance texts', () => {
  const all: ColabGuidance[] = [
    quotaExhaustedGuidance('free', 15, false),
    quotaExhaustedGuidance('pro', 15, true),
    capacityUnavailableGuidance('T4', 15, false),
    capacityUnavailableGuidance('L4', 15, true),
    runtimesInUseGuidance(15, true),
    accountBlockedGuidance(false),
    accountBlockedGuidance(true),
    gaveUpWaitingGuidance('quota', 30, true),
    gaveUpWaitingGuidance('capacity', 30, false),
    runtimeReclaimedGuidance(null, 'free'),
    runtimeReclaimedGuidance(40, 'pro'),
    runtimeLostForGoodGuidance(3),
    reconnectingGuidance(),
    reconnectingGuidance(false),
    networkOfflineGuidance(),
    networkOfflineGuidance(false),
    sessionLimitGuidance('free', 25, 12),
    sessionLimitGuidance('pro', 25, 12),
    sessionLimitGuidance('pro_plus', 25, 24),
    reauthRequiredGuidance(),
    notSignedInGuidance(),
    freeTierTipsGuidance(),
    unitsUnknownGuidance()
  ]

  it('always has a title and a body in plain sentences', () => {
    for (const entry of all) {
      expect(entry.title.length).toBeGreaterThan(5)
      expect(entry.body.length).toBeGreaterThan(40)
      expect(entry.body).not.toMatch(/undefined|NaN|\s{2,}/)
    }
  })

  it('does not claim more than was observed or promise a result', () => {
    const text = all.map((entry) => `${entry.title} ${entry.body}`).join('\n')
    expect(text).not.toMatch(/30 to 60 minutes|well under one unit|paying users need it|extend the wait|after about \d+ hours/i)
    expect(sessionLimitGuidance('free', 25, 12).body).toContain('at most 12 hours')
    expect(sessionLimitGuidance('pro_plus', 25, 24).body).toContain('up to 24 hours')
    expect(sessionLimitGuidance('pro', 25, 12).body).toContain('does not publish')
    expect(sessionLimitGuidance('pro', 25, 12).body).not.toContain('24')
    expect(unitsUnknownGuidance().body).toContain('Runtime → View resources')
    expect(freeTierTipsGuidance().body).toContain('cannot promise')
  })

  it('says what a blocked account means and that nothing is retried', () => {
    const blocked = accountBlockedGuidance(false)
    expect(blocked).toMatchObject({ code: 'account-blocked', severity: 'error' })
    expect(blocked.body).toContain('not other Google products')
    expect(blocked.body).toContain('will not try again by itself')
  })

  it('picks the standing note by plan', () => {
    expect(trainingGuidance('free')?.code).toBe('free-tier-tips')
    expect(trainingGuidance('pro')?.code).toBe('units-unknown')
    expect(trainingGuidance('unknown')).toBeNull()
    expect(quotaExhaustedGuidance('unknown', 15, false).body).not.toMatch(/free Colab/i)
  })
})

describe('saved state and remote layout', () => {
  it('round-trips and survives garbage', () => {
    const state = emptyState()
    state.runtime = { name: 'runtimes/nam-bot-1', gpu: 'T4', spec: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }, startedAt: '2026-12-10T08:00:00.000Z', kernelId: 'k1', installedSpec: 'neural-amp-modeler' }
    state.job = { jobId: 'job-1', logOffset: 120, esrOffset: 60, startedAt: '2026-12-10T08:01:00.000Z', restartCount: 1 }
    state.knownRuntimes = ['runtimes/nam-bot-1']
    state.createTimes = [1, 2]
    state.refusal = { at: 5, kind: 'runtimes-in-use', retryAt: 9, attempt: 2 }
    state.blockedAt = '2026-12-10T09:00:00.000Z'
    expect(parseState(JSON.stringify(state))).toEqual(state)
    expect(parseState('not json')).toEqual(emptyState())
    expect(parseState(JSON.stringify({ version: 2, runtime: state.runtime }))).toEqual(emptyState())
    expect(parseState(JSON.stringify({ version: 1, runtime: { name: 5 }, job: {}, knownRuntimes: [1, 'a'], refusal: { kind: 'nope' } })))
      .toEqual({ ...emptyState(), knownRuntimes: ['a'] })
  })

  it('keeps every job in its own folder on the runtime', () => {
    const paths = remoteJobPaths('job/../1')
    expect(paths.workspace).toBe('content/nam-bot/jobs/job_.._1')
    expect(paths.exitCode.startsWith(`${paths.workspace}/`)).toBe(true)
  })

  it('reads checkpoint epochs and trims ESR history to a checkpoint', () => {
    expect(completedEpochsOfCheckpoint('checkpoint_epoch_epoch=0012.ckpt')).toBe(13)
    expect(completedEpochsOfCheckpoint('checkpoint_epoch_0000.ckpt')).toBe(1)
    expect(completedEpochsOfCheckpoint('epoch=0012_step=130_ESR=1.0e-02_MSE=1.0e-05.ckpt')).toBeNull()
    const history = '{"epoch":1,"models":[]}\n{"epoch":2,"models":[]}\n{"epoch":3,"models":[]}\n{"epoch":4,'
    expect(truncateEsrHistory(history, 2)).toBe('{"epoch":1,"models":[]}\n{"epoch":2,"models":[]}\n')
    expect(truncateEsrHistory(history, 0)).toBe('')
  })
})

describe('kernel cells', () => {
  it('tags every cell so it can be recognized', () => {
    expect(parseCellMarker(installCell('neural-amp-modeler==0.13.0'))).toEqual({ kind: 'install', packageSpec: 'neural-amp-modeler==0.13.0' })
    expect(parseCellMarker(resetJobCell('/content/nam-bot/jobs/j', true))).toEqual({ kind: 'reset-job', workspaceDir: '/content/nam-bot/jobs/j', wipeOutputs: true })
    expect(parseCellMarker(latencyCell('/a.wav', '/b.wav'))?.kind).toBe('latency')
    expect(parseCellMarker('print(1)')).toBeNull()
    // The marker is a Python comment, so the cell still runs as written.
    expect(installCell('x').split('\n')[0].startsWith('#')).toBe(true)
  })

  it('reads the latency analyzer result', () => {
    const ok = parseLatencyOutput(`noise\n${LATENCY_PREFIX}${JSON.stringify({ ok: true, recommendedLatency: 14, inputVersion: '3.0.0', strongInputMatch: true, warnings: { matchesLookahead: true, disagreementTooHigh: false }, delays: [14, 14], errorMessage: null })}\n`)
    expect(ok).toMatchObject({ ok: true, recommendedLatency: 14, inputVersion: '3.0.0', warnings: { matchesLookahead: true, disagreementTooHigh: false }, delays: [14, 14] })
    expect(parseLatencyOutput('Traceback...').ok).toBe(false)
    expect(parseLatencyOutput(`${LATENCY_PREFIX}{"ok": false, "recommendedLatency": null, "errorMessage": "bad file"}`).errorMessage).toBe('bad file')
    expect(parseLatencyOutput(`${LATENCY_PREFIX}{oops`).ok).toBe(false)
  })
})
