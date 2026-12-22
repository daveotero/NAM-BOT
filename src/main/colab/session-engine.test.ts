import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COLAB_SETTINGS } from '../types/colab'
import { ColabApiClient } from './colab-api'
import { JupyterRuntimeClient, RuntimeConnectionProvider } from './jupyter-transport'
import { parseState } from './session-state'
import { CAPACITY_REFUSAL, FakeClock, FakeColab, QUOTA_REFUSAL } from './testing/fake-colab'
import { createCapturingLogger, createHarness, createRecorder, expectedTrainerLog, Harness, MemoryStateStore, MemoryTokenStore, removeTestFolders, signedInTokens } from './testing/harness'

const MINUTE = 60_000
const lateRefusals = [
  { code: 9, message: 'No capacity', kind: 'capacity' },
  { code: 9, message: 'Quota exhausted', kind: 'quota' },
  { code: 8, message: 'Rate limit', kind: 'rate-limit' },
  { code: 9, message: 'DENYLISTED', kind: 'blocked' }
]

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  removeTestFolders()
})

function createTimes(harness: Harness): number[] {
  return harness.world.createRequests.map((request) => request.at - harness.world.createRequests[0].at)
}

describe('running a job', () => {
  it.each(['preference', 'eligibility'])('uses current GPU %s when a capacity wait ends', async change => {
    const h = createHarness()
    h.world.paidAccount()
    h.world.refuse(QUOTA_REFUSAL, 1)
    const run = h.start('job')
    await h.clock.advance(MINUTE)
    expect(h.engine.getStatus().phase).toBe('waiting-for-capacity')
    if (change === 'preference') h.engine.updateSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, preferredGpu: 'T4' })
    else h.world.specs = h.world.specs.filter(spec => spec.key.accelerator !== 'L4')
    expect((await h.clock.runUntil(run.promise)).gpu).toBe('T4')
    expect(h.world.createRequests.map(request => request.accelerator)).toEqual(['L4', 'T4'])
    expect(createTimes(h)).toEqual([0, 15 * MINUTE])
  })

  it('distinguishes the signed-out placeholder from an empty signed-in GPU list', async () => {
    const h = createHarness({ signedIn: false })
    h.world.specs = []
    expect(await h.engine.listGpuOptions()).toEqual([
      { id: 'auto', label: 'Automatic (recommended)', eligible: true, computeUnitsPerHour: null }
    ])
    expect(h.world.apiCalls).toBe(0)
    const signIn = h.engine.signIn()
    await h.clock.flush()
    h.fakeAuth.completeSignIn('user@example.test')
    await signIn
    expect(await h.engine.listGpuOptions()).toEqual([
      { id: 'auto', label: 'Automatic (unavailable)', eligible: false, computeUnitsPerHour: null }
    ])
    expect((await h.clock.runUntil(h.start('empty').promise)).message).toContain('No eligible Colab GPU')
    expect(h.world.createRequests).toHaveLength(0)
  })

  it('reports an offline GPU list, then recovers with only a manual GPU eligible', async () => {
    const h = createHarness()
    await h.engine.whenReady()
    h.world.offline = true
    await expect(h.engine.listGpuOptions()).rejects.toThrow('connection')
    h.world.offline = false
    h.world.paidAccount()
    h.world.specs = h.world.specs.filter(spec => spec.key.accelerator === 'A100')
    await expect(h.engine.listGpuOptions()).resolves.toMatchObject([{ id: 'auto', eligible: false }, { id: 'A100', eligible: true }])
  })

  it('keeps the local option while verifying a reclaimed warm GPU', async () => {
    const h = createHarness()
    await h.clock.runUntil(h.start('previous').promise)
    h.world.reclaim()
    h.world.refuse(QUOTA_REFUSAL)
    const local = new AbortController()
    let assigned = false
    h.engine.onStatus(status => {
      if (status.jobId === 'next' && (status.phase === 'starting-runtime' || status.runtime)) assigned = true
    })
    const next = h.start('next', { localReady: local.signal, mayUseLocalLane: () => !assigned })
    await h.clock.advance(MINUTE)
    expect(h.engine.getStatus().phase).toBe('waiting-for-capacity')
    expect(h.statuses.some(status => status.jobId === 'next' && status.message.includes('previous job'))).toBe(true)
    expect(assigned).toBe(false)
    local.abort()
    expect((await h.clock.runUntil(next.promise)).outcome).toBe('fallback-to-local')
    expect(h.world.createdCount()).toBe(1)
  })

  it('hands off while a warm runtime probe is offline without pinning the job', async () => {
    const h = createHarness()
    await h.clock.runUntil(h.start('previous').promise)
    const local = new AbortController()
    h.world.offline = true
    const next = h.start('next', { localReady: local.signal, mayUseLocalLane: () => true })
    await h.clock.advance(5_000)
    expect(h.engine.getStatus()).toMatchObject({ jobId: 'next', phase: 'requesting-runtime', runtime: null })
    local.abort()
    expect((await h.clock.runUntil(next.promise, 2_000)).outcome).toBe('fallback-to-local')
    expect(h.world.createdCount()).toBe(1)
  })

  it.each(['SUBSCRIPTION_TIER_FREE', 'unknown', 'SUBSCRIPTION_TIER_PRO'])('uses eligible L4 on %s and reuses the healthy GPU', async tier => {
    const harness = createHarness()
    harness.world.paidAccount()
    harness.world.tier = tier
    expect((await harness.clock.runUntil(harness.start('one').promise)).gpu).toBe('L4')
    harness.engine.updateSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, preferredGpu: 'T4' })
    expect((await harness.clock.runUntil(harness.start('two').promise)).gpu).toBe('L4')
    expect(harness.world.createRequests).toHaveLength(1)
  })

  it('returns Both to a compatible local backend when no eligible standard GPU exists', async () => {
    const harness = createHarness()
    harness.world.specs = []
    const job = { ...harness.request('one').job, trainingTarget: 'both' } as const
    const first = harness.start('one', { job, localReady: new AbortController().signal })
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('fallback-to-local')
    expect(harness.world.createRequests).toHaveLength(0)
    expect(harness.world.uploads).toHaveLength(0)
  })

  it('keeps a live wait and cooldown through Both → Colab instead of yielding to a stale local signal', async () => {
    const harness = createHarness()
    const local = new AbortController()
    let both = true
    harness.world.refuse(QUOTA_REFUSAL, 1)
    const first = harness.start('one', { mayUseLocalLane: () => both, localReady: local.signal })
    await harness.clock.advance(MINUTE)
    both = false
    local.abort()
    expect(harness.engine.getStatus().phase).toBe('waiting-for-capacity')
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE])
  })

  it('checks the approved account before creating a GPU or uploading audio', async () => {
    const harness = createHarness()
    const first = harness.start('one', { uploadSignedInAt: 'different-account' })
    expect((await harness.clock.runUntil(first.promise)).message).toContain('sign-in changed')
    expect(harness.world.createRequests).toHaveLength(0)
    expect(harness.world.uploads).toHaveLength(0)
  })

  it('keeps training when sign-out is attempted during a run', async () => {
    const harness = createHarness()
    harness.world.epochMs = 3 * MINUTE
    const first = harness.start('one')
    await harness.clock.advance(2 * MINUTE)
    await expect(harness.engine.signOut()).rejects.toThrow('Finish or stop')
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('completed')
  })

  it('yields an unassigned Both job without erasing the account cooldown', async () => {
    const harness = createHarness()
    const local = new AbortController()
    harness.world.refuse(QUOTA_REFUSAL, 1)
    const first = harness.start('one', { job: { ...harness.request('one').job, trainingTarget: 'both' }, localReady: local.signal })
    await harness.clock.advance(MINUTE)
    expect(harness.engine.getStatus().phase).toBe('waiting-for-capacity')
    local.abort()
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('fallback-to-local')
    expect(harness.world.uploads).toHaveLength(0)
    expect((await harness.clock.runUntil(harness.start('two').promise)).outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE])
  })

  it('cleans up a racing allocation before returning a job to the local lane', async () => {
    const harness = createHarness()
    const local = new AbortController()
    const create = harness.world.api.createRuntimeAndWait
    harness.world.api.createRuntimeAndWait = async (spec, options) => {
      const runtime = await create(spec, options)
      local.abort()
      return runtime
    }
    const first = harness.start('one', { job: { ...harness.request('one').job, trainingTarget: 'both' }, localReady: local.signal })
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('fallback-to-local')
    expect(harness.world.createRequests[0].created).toBe(true)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.world.uploads).toHaveLength(0)
    expect(first.recorder.started).toHaveLength(0)
  })

  it('does not hand off a racing allocation when deletion cannot be confirmed', async () => {
    const harness = createHarness()
    const local = new AbortController()
    harness.world.createDelayMs = 30_000
    harness.world.api.deleteRuntime = async () => { throw new Error('Deletion unavailable') }
    const first = harness.start('one', { job: { ...harness.request('one').job, trainingTarget: 'both' }, localReady: local.signal })
    await harness.clock.advance(5_000)
    local.abort()
    const result = await harness.clock.runUntil(first.promise)
    expect(result.outcome).toBe('failed')
    expect(result.message).toContain('confirm release')
    expect(harness.world.uploads).toHaveLength(0)
    expect(first.recorder.started).toHaveLength(0)
  })

  it('does not move a started Both job to local after GPU reclaim and a wait limit', async () => {
    const harness = createHarness({ settings: { fallbackToLocal: true, maxQueueWaitMinutes: 1 } })
    const local = new AbortController()
    harness.world.epochMs = 3 * MINUTE
    const first = harness.start('one', { job: { ...harness.request('one').job, trainingTarget: 'both' }, localReady: local.signal })
    await harness.clock.advance(2 * MINUTE)
    harness.world.refuse(QUOTA_REFUSAL)
    harness.world.reclaim()
    local.abort()
    const result = await harness.clock.runUntil(first.promise)
    expect(first.recorder.started).toHaveLength(1)
    expect(result.outcome).toBe('failed')
    expect(result.restartCount).toBe(1)
  })

  it('ignores local availability after GPU allocation', async () => {
    const harness = createHarness()
    const local = new AbortController()
    harness.engine.onStatus(status => { if (status.phase === 'starting-runtime') local.abort() })
    const first = harness.start('one', { job: { ...harness.request('one').job, trainingTarget: 'both' }, localReady: local.signal })
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('completed')
    expect(local.signal.aborted).toBe(true)
    expect(first.recorder.started).toHaveLength(1)
  })

  it('trains, streams the output once, mirrors side files and downloads the results', async () => {
    const harness = createHarness()
    const { promise, recorder, request } = harness.start('job-1')
    const result = await harness.clock.runUntil(promise)

    expect(result.outcome).toBe('completed')
    expect(result.exitCode).toBe(0)
    expect(result.gpu).toBe('T4')
    expect(result.epochsCompleted).toBe(10)
    expect(recorder.terminal).toBe(expectedTrainerLog(10))
    expect(recorder.started).toEqual([{ resumed: false, gpu: 'T4' }])
    expect(recorder.latency[0]?.recommendedLatency).toBe(12)
    expect(recorder.epochs[recorder.epochs.length - 1]).toBe(10)

    const history = readFileSync(join(request.workspaceDir, 'esr-history.jsonl'), 'utf8').trim().split('\n')
    expect(history).toHaveLength(10)
    expect(existsSync(join(request.workspaceDir, 'training-controls', 'ready.json'))).toBe(true)
    expect(existsSync(join(request.workspaceDir, 'final-report-evidence.json'))).toBe(true)
    const model = result.downloadedFiles.find((file) => file.localPath.endsWith('model.nam'))
    expect(model?.localPath.startsWith(request.outputRootDir)).toBe(true)
    expect(readFileSync(model?.localPath ?? '', 'utf8')).toContain('nam')
    // Everything written locally stays inside the two folders the queue handed over.
    for (const file of result.downloadedFiles) {
      expect(file.localPath.startsWith(request.outputRootDir) || file.localPath.startsWith(request.workspaceDir)).toBe(true)
    }
    // The trainer got the analyzed latency and the GPU.
    const kinds = harness.world.cells.map((cell) => cell.kind)
    expect(kinds).toEqual(['install', 'reset-job', 'latency', 'training', 'remove-job'])
  })

  it('reports a failing trainer as completed with its exit code', async () => {
    const harness = createHarness()
    harness.world.exitCode = 3
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('completed')
    expect(result.exitCode).toBe(3)
  })

  it('refuses to run without a sign-in and says what to do', async () => {
    const harness = createHarness({ signedIn: false })
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('failed')
    expect(result.guidance?.code).toBe('reauth-required')
    expect(harness.world.createRequests).toHaveLength(0)
    expect(harness.engine.getStatus().phase).toBe('error')
  })

  it('forwards a live export request to the trainer and brings the model back', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 20
    const { promise, request } = harness.start('job-1')
    await harness.clock.advance(60_000)
    const controls = join(request.workspaceDir, 'training-controls')
    expect(existsSync(join(controls, 'ready.json'))).toBe(true)
    const id = '11111111-2222-3333-4444-555555555555'
    writeFileSync(join(controls, 'request.json'), JSON.stringify({ id, action: 'export', expiresAt: harness.clock.now() / 1000 + 180 }))
    await harness.clock.advance(10_000)
    expect(existsSync(join(controls, 'request.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(controls, `${id}.json`), 'utf8')).ok).toBe(true)
    expect(existsSync(join(controls, id, 'model.nam'))).toBe(true)
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
  })

  it('mirrors ready.json again after the queue removed it', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 20
    const { promise, request } = harness.start('job-1')
    await harness.clock.advance(60_000)
    const ready = join(request.workspaceDir, 'training-controls', 'ready.json')
    expect(existsSync(ready)).toBe(true)
    // The queue deletes it on (re)start.
    rmSync(ready)
    await harness.clock.advance(20_000)
    expect(existsSync(ready)).toBe(true)
    await harness.engine.cancelJob('job-1')
    await harness.clock.runUntil(promise)
  })
})

describe('waiting in line for a GPU', () => {
  it.each(lateRefusals)('honors a reconciled $kind refusal after polling fails during an active job', async ({ code, message, kind }) => {
    const h = createHarness()
    const { clock, world, stateStore, engine } = h
    world.paidAccount()
    const start = clock.now()
    const submissions: number[] = []
    const create = world.api.createRuntimeAndWait
    world.api.createRuntimeAndWait = async (spec, options) => {
      const beforeSubmit = (): void => {
        options?.beforeSubmit?.()
        submissions.push(clock.now() - start)
      }
      if (submissions.length) return create(spec, { ...options, beforeSubmit })
      beforeSubmit()
      const name = 'operations/accepted'
      options?.onOperation?.({ name, done: false, error: null, response: null })
      world.operations.set(name, { name, done: true, error: { code, message, details: [] }, response: null })
      throw new TypeError('fetch failed')
    }
    const run = h.start('active')
    await clock.flush()
    const state = parseState(stateStore.serialized)
    expect(state.pendingCreate).toBeNull()
    expect(submissions).toEqual([0])
    if (kind === 'blocked') {
      expect(state.blockedAt).toBe(new Date(start).toISOString())
      expect((await clock.runUntil(run.promise)).message).toContain('blocked')
      await clock.advance(60 * MINUTE)
      expect(submissions).toEqual([0])
      expect(world.uploads).toHaveLength(0)
      return
    }
    expect(state.refusal).toMatchObject({ kind, attempt: 1, retryAt: start + 15 * MINUTE })
    expect(engine.getStatus().phase).toBe('waiting-for-capacity')
    await clock.advance(15 * MINUTE - 1)
    expect(submissions).toEqual([0])
    await clock.advance(1)
    expect(submissions).toEqual([0, 15 * MINUTE])
    expect((await clock.runUntil(run.promise)).outcome).toBe('completed')
  })

  it('retries 15 minutes apart, says why it waits and when it asks again', async () => {
    const harness = createHarness()
    harness.world.refuse(QUOTA_REFUSAL, 2)
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(MINUTE)

    const waiting = harness.engine.getStatus()
    expect(waiting.phase).toBe('waiting-for-capacity')
    expect(waiting.guidance?.code).toBe('quota-exhausted')
    expect(waiting.attempt).toBe(1)
    expect(Date.parse(waiting.nextRetryAt ?? '') - harness.world.createRequests[0].at).toBe(15 * MINUTE)
    expect(recorder.logs.some((line) => line.includes('asks again in 15 minutes'))).toBe(true)

    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE, 30 * MINUTE])
    expect(result.queueWaitMs).toBe(30 * MINUTE)
    // Refused creations left nothing behind and nothing was deleted to "retry".
    expect(harness.world.deleted).toEqual([])
  })

  it('treats a bare FAILED_PRECONDITION (status 9) as a refusal to wait out', async () => {
    const harness = createHarness()
    harness.world.refuse({ message: 'Colab could not create the runtime: precondition failed', status: 9 }, 1)
    const { promise } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    expect(harness.engine.getStatus().phase).toBe('waiting-for-capacity')
    expect(harness.engine.getStatus().guidance?.code).toBe('capacity-unavailable')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE])
  })

  it('backs off exponentially on a rate limit (status 8)', async () => {
    const harness = createHarness()
    harness.world.refuse({ message: 'Colab could not create the runtime: rate limit exceeded', status: 8 }, 3)
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE, 45 * MINUTE, 105 * MINUTE])
  })

  it('waits on the slow schedule when the usage-time quota is used up', async () => {
    const harness = createHarness()
    harness.world.refuse({ message: 'Colab could not create the runtime: usage limit reached', status: 9, reason: 'QUOTA_EXCEEDED_USAGE_TIME' }, 1)
    const { promise } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    expect(harness.engine.getStatus().guidance?.code).toBe('quota-exhausted')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE])
  })

  it.each(['auto', 'L4'])('falls back to T4 at once when L4 has no capacity (%s)', async (preferredGpu) => {
    const harness = createHarness({ settings: { preferredGpu } })
    harness.world.paidAccount()
    harness.world.refuse(CAPACITY_REFUSAL, Number.POSITIVE_INFINITY, 'L4')
    const { promise, recorder } = harness.start('job-1')
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(result.gpu).toBe('T4')
    expect(harness.world.createRequests.map((request) => request.accelerator)).toEqual(['L4', 'T4'])
    expect(createTimes(harness)).toEqual([0, 0])
    expect(recorder.logs.some((line) => line.includes('trying T4'))).toBe(true)
  })

  it('reports fallback-to-local when the wait limit passes, without asking again early', async () => {
    const harness = createHarness({ settings: { maxQueueWaitMinutes: 20, fallbackToLocal: true } })
    harness.world.refuse(QUOTA_REFUSAL)
    const { promise } = harness.start('job-1')
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('fallback-to-local')
    expect(result.guidance?.code).toBe('quota-exhausted')
    expect(result.exitCode).toBeNull()
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE])
    expect(Date.parse(result.finishedAt) - Date.parse(result.startedAt)).toBe(20 * MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('fails with guidance when the wait limit passes and fallback is off', async () => {
    const harness = createHarness({ settings: { maxQueueWaitMinutes: 10, fallbackToLocal: false } })
    harness.world.refuse(CAPACITY_REFUSAL)
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('failed')
    expect(result.guidance?.severity).toBe('error')
    expect(harness.world.createRequests).toHaveLength(1)
  })

  it('applies a wait limit that is set while already waiting', async () => {
    const harness = createHarness()
    harness.world.refuse(QUOTA_REFUSAL)
    const { promise } = harness.start('job-1')
    await harness.clock.advance(5 * MINUTE)
    harness.engine.updateSettings({ enabled: true, trainingLocation: 'local', preferredGpu: 'auto', keepWarmMinutes: 10, releaseOnQuit: true, maxQueueWaitMinutes: 6, fallbackToLocal: true })
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('fallback-to-local')
    expect(harness.world.createRequests).toHaveLength(1)
    expect(Date.parse(result.finishedAt) - Date.parse(result.startedAt)).toBe(6 * MINUTE)
  })

  it('does not ask Colab again before the saved retry time after an app restart', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    const stateStore = new MemoryStateStore()
    world.refuse(QUOTA_REFUSAL, 1)
    const first = createHarness({ clock, world, stateStore })
    const run = first.start('job-1')
    await clock.advance(5 * MINUTE)
    await first.engine.dispose()
    expect((await clock.runUntil(run.promise)).outcome).toBe('canceled')

    const second = createHarness({ clock, world, stateStore, root: first.root })
    const again = second.start('job-1')
    await clock.advance(5 * MINUTE)
    expect(world.createRequests).toHaveLength(1)
    expect(second.engine.getStatus().phase).toBe('waiting-for-capacity')
    expect((await clock.runUntil(again.promise)).outcome).toBe('completed')
    expect(world.createRequests.map((request) => request.at - world.createRequests[0].at)).toEqual([0, 15 * MINUTE])
  })

  it('paces creations so it can never loop create and delete', async () => {
    const harness = createHarness({ timings: { releaseGraceMs: 1_000 } })
    harness.world.totalEpochs = 1
    for (const jobId of ['a', 'b', 'c']) {
      expect((await harness.clock.runUntil(harness.start(jobId).promise)).outcome).toBe('completed')
      await harness.engine.releaseRuntime()
    }
    const { promise } = harness.start('d')
    await harness.clock.advance(MINUTE)
    expect(harness.world.createRequests).toHaveLength(3)
    expect(harness.engine.getStatus().phase).toBe('waiting-for-capacity')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(harness.world.createRequests[3].at - harness.world.createRequests[0].at).toBe(15 * MINUTE)
  })
})

describe('account-level refusals', () => {
  const DENYLISTED = { message: 'Colab could not create the runtime: suspected abusive activity', status: 9, reason: 'DENYLISTED' }
  const TOO_MANY = { message: 'Colab could not create the runtime: limit reached', status: 9, reason: 'TOO_MANY_ACTIVE_RUNTIMES' }

  it('stops at once on DENYLISTED and never asks again by itself', async () => {
    const harness = createHarness()
    harness.world.refuse(DENYLISTED)
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('failed')
    expect(result.guidance?.code).toBe('account-blocked')
    expect(result.guidance?.severity).toBe('error')
    expect(result.guidance?.body).toContain('will not try again by itself')
    expect(harness.world.createRequests).toHaveLength(1)
    expect(harness.engine.getStatus().phase).toBe('error')

    // The next queued job does not contact Colab at all, also after a restart.
    const next = await harness.clock.runUntil(harness.start('job-2').promise)
    expect(next.guidance?.code).toBe('account-blocked')
    const restarted = createHarness({ clock: harness.clock, world: harness.world, stateStore: harness.stateStore, root: harness.root })
    expect((await harness.clock.runUntil(restarted.start('job-3').promise)).guidance?.code).toBe('account-blocked')
    expect(harness.world.createRequests).toHaveLength(1)
  })

  it('lets a blocked job train locally when fallback is on, and a new sign-in clears the block', async () => {
    const harness = createHarness({ settings: { fallbackToLocal: true } })
    harness.world.refuse(DENYLISTED, 1)
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('fallback-to-local')
    expect(result.guidance?.code).toBe('account-blocked')

    const signIn = harness.engine.signIn()
    await harness.clock.flush()
    harness.fakeAuth.completeSignIn('user@example.com')
    await signIn
    expect((await harness.clock.runUntil(harness.start('job-2').promise)).outcome).toBe('completed')
  })

  it('releases its own leftover runtime on TOO_MANY_ACTIVE_RUNTIMES and asks again at once', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.addForeignRuntime('runtimes/users-notebook')
    world.addForeignRuntime('runtimes/nam-bot-leftover')
    // A runtime of ours that an earlier session could not delete, and that the startup
    // cleanup could not reach either (offline at launch).
    const state = parseState(null)
    state.knownRuntimes = ['runtimes/nam-bot-leftover']
    world.offline = true
    const harness = createHarness({ clock, world, stateStore: new MemoryStateStore(JSON.stringify(state)) })
    await harness.engine.whenReady()
    world.offline = false
    world.refuse(TOO_MANY, 1)
    const { promise, recorder } = harness.start('job-1')
    const result = await clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(world.deleted).toEqual(['runtimes/nam-bot-leftover'])
    expect(world.runtimes.get('runtimes/users-notebook')?.alive).toBe(true)
    expect(recorder.logs.some((line) => line.includes('left over from an earlier NAM-BOT session'))).toBe(true)
    expect(world.createRequests.map((request) => request.at - world.createRequests[0].at)).toEqual([0, 0])
  })

  it('tells the user another session holds the allowance when none of the runtimes is ours', async () => {
    const harness = createHarness()
    harness.world.addForeignRuntime('runtimes/users-notebook')
    harness.world.refuse(TOO_MANY, 1)
    const { promise } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    const status = harness.engine.getStatus()
    expect(status.phase).toBe('waiting-for-capacity')
    expect(status.guidance?.title).toContain('Another Colab session')
    expect(harness.world.deleted).toEqual([])
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(createTimes(harness)).toEqual([0, 15 * MINUTE])
    expect(harness.world.runtimes.get('runtimes/users-notebook')?.alive).toBe(true)
  })
})

describe('one runtime for consecutive jobs', () => {
  it('reuses the runtime, installs NAM once and uploads the capture once', async () => {
    const harness = createHarness()
    expect((await harness.clock.runUntil(harness.start('job-1').promise)).outcome).toBe('completed')
    expect(harness.engine.getStatus().phase).toBe('keeping-warm')
    expect((await harness.clock.runUntil(harness.start('job-2').promise)).outcome).toBe('completed')
    expect((await harness.clock.runUntil(harness.start('job-3').promise)).outcome).toBe('completed')

    expect(harness.world.createdCount()).toBe(1)
    expect(harness.world.deleted).toEqual([])
    expect(harness.world.cells.filter((cell) => cell.kind === 'install')).toHaveLength(1)
    expect(harness.world.uploads.filter((path) => path.includes('/data/'))).toHaveLength(2)
    expect(harness.world.cells.filter((cell) => cell.kind === 'training')).toHaveLength(3)
  })

  it('distinguishes different audio with identical names, lengths and modification times', async () => {
    const harness = createHarness()
    const { job } = harness.request('job-1')
    mkdirSync(join(harness.root, 'other'))
    job.outputAudioPath = join(harness.root, 'other', 'input.wav')
    const stamp = new Date('2026-12-10T08:00:00Z')
    const capture = (path: string, value: number): void => {
      writeFileSync(path, Buffer.alloc(131072, value))
      utimesSync(path, stamp, stamp)
    }
    capture(job.inputAudioPath, 1)
    capture(job.outputAudioPath, 2)
    expect((await harness.clock.runUntil(harness.start('job-1', { job }).promise)).outcome).toBe('completed')
    capture(job.outputAudioPath, 3)
    expect((await harness.clock.runUntil(harness.start('job-2', { job: { ...job, id: 'job-2' } }).promise)).outcome).toBe('completed')

    const uploads = harness.world.uploads.filter((path: string): boolean => path.includes('/data/'))
    expect(harness.world.createdCount()).toBe(1)
    expect(uploads).toHaveLength(3)
    expect(new Set(uploads).size).toBe(3)
  })

  it('gets a new runtime when Colab took the idle one back between jobs', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 30 } })
    harness.world.paidAccount()
    expect((await harness.clock.runUntil(harness.start('job-1').promise)).outcome).toBe('completed')
    harness.world.reclaim()
    const { promise, recorder } = harness.start('job-2')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(2)
    expect(recorder.logs.some((line) => line.includes('took the idle GPU back'))).toBe(true)
  })
})

describe('keeping the runtime warm', () => {
  it('keeps a paid runtime for keepWarmMinutes with the websocket held, then releases it', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 10 } })
    harness.world.paidAccount()
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    const finishedAt = Date.parse(result.finishedAt)
    const status = harness.engine.getStatus()
    expect(status.phase).toBe('keeping-warm')
    expect(Date.parse(status.warmUntil ?? '') - finishedAt).toBe(10 * MINUTE)
    expect(harness.world.heldSocketCount()).toBe(1)

    await harness.clock.advance(9 * MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
    await harness.clock.advance(2 * MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.world.deleted).toHaveLength(1)
    expect(harness.engine.getStatus().phase).toBe('idle')
    expect(harness.engine.getStatus().runtime).toBeNull()
    expect(harness.world.heldSocketCount()).toBe(0)
    // Nothing but real work ever ran on the runtime.
    expect(harness.world.cells.map((cell) => cell.kind)).toEqual(['install', 'reset-job', 'latency', 'training', 'remove-job'])
  })

  it('releases a free runtime as soon as the queue is empty, whatever keepWarmMinutes says', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 60 } })
    await harness.clock.runUntil(harness.start('job-1').promise)
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
    await harness.clock.advance(31_000)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.engine.getStatus().phase).toBe('idle')
  })

  it('treats an unknown plan as free', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 60 } })
    harness.world.tier = 'SUBSCRIPTION_TIER_UNSPECIFIED'
    await harness.clock.runUntil(harness.start('job-1').promise)
    await harness.clock.advance(31_000)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('notices when Colab takes the warm runtime back', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 30 } })
    harness.world.paidAccount()
    await harness.clock.runUntil(harness.start('job-1').promise)
    harness.world.reclaim()
    await harness.clock.advance(2 * MINUTE)
    expect(harness.engine.getStatus().phase).toBe('idle')
    expect(harness.engine.getStatus().runtime).toBeNull()
    expect(harness.world.deleted).toEqual([])
  })

  it('applies a shorter keep-warm setting to a runtime that is already idle', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 30 } })
    harness.world.paidAccount()
    await harness.clock.runUntil(harness.start('job-1').promise)
    await harness.clock.advance(5 * MINUTE)
    harness.engine.updateSettings({ enabled: true, trainingLocation: 'local', preferredGpu: 'auto', keepWarmMinutes: 6, maxQueueWaitMinutes: 0, fallbackToLocal: false, releaseOnQuit: true })
    await harness.clock.advance(2 * MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('deletes the runtime on quit when releaseOnQuit is on', async () => {
    const harness = createHarness({ settings: { releaseOnQuit: true } })
    harness.world.totalEpochs = 50
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    const disposing = harness.engine.dispose()
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    await harness.clock.runUntil(disposing)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })
})

describe('staying connected', () => {
  it('re-attaches the held websocket after a drop and counts it', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 30
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    expect(harness.engine.getStatus().phase).toBe('training')
    expect(harness.world.heldSocketCount()).toBe(1)

    harness.world.dropHeldSockets()
    await harness.clock.flush()
    const dropped = harness.engine.getStatus()
    expect(dropped.phase).toBe('reconnecting')
    expect(dropped.guidance?.code).toBe('reconnecting')

    await harness.clock.advance(6_000)
    expect(harness.engine.getStatus().phase).toBe('training')
    expect(harness.engine.getStatus().reconnectCount).toBe(1)
    expect(harness.world.heldSocketCount()).toBe(1)

    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(result.reconnectCount).toBe(1)
    expect(recorder.terminal).toBe(expectedTrainerLog(30))
  })

  it('waits through a network outage and catches up without losing or repeating output', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(MINUTE)

    harness.world.offline = true
    harness.world.dropHeldSockets()
    await harness.clock.advance(MINUTE)
    const offline = harness.engine.getStatus()
    expect(offline.phase).toBe('reconnecting')
    expect(offline.guidance?.code).toBe('network-offline')
    const before = recorder.terminal

    // A slept laptop: nothing gets through for three minutes while Colab keeps training.
    await harness.clock.advance(3 * MINUTE)
    expect(recorder.terminal).toBe(before)
    harness.world.offline = false
    await harness.clock.advance(MINUTE)
    expect(harness.engine.getStatus().phase).toBe('training')
    expect(recorder.logs.some((line) => line.includes('Reconnected to Colab'))).toBe(true)

    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(recorder.terminal).toBe(expectedTrainerLog(100))
    expect(harness.world.createdCount()).toBe(1)
  })

  it('waits for the connection before asking for a GPU when offline at the start', async () => {
    const harness = createHarness()
    harness.world.offline = true
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    expect(harness.engine.getStatus().guidance?.code).toBe('network-offline')
    expect(harness.world.createRequests).toHaveLength(0)
    harness.world.offline = false
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
  })
})

describe('when Colab takes the runtime back', () => {
  it('mirrors the first validated checkpoint before the five-minute refresh on short jobs', async () => {
    const harness = createHarness()
    const { promise, request } = harness.start('job-1')
    await harness.clock.advance(30_000)
    expect(harness.engine.getStatus().phase).toBe('training')
    const best = join(request.workspaceDir, 'colab-resume', 'outputs', '2026-12-10-08-00-01', '0000_10_1.000e-3_1.000e-6.ckpt')
    expect(readFileSync(best, 'utf8')).toBe('validated')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
  })

  it('starts the job again on a new runtime when no checkpoint was saved yet', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 30
    harness.world.epochMs = 3 * MINUTE
    const { promise, recorder, request } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    harness.world.reclaim()
    const result = await harness.clock.runUntil(promise)

    expect(result.outcome).toBe('completed')
    expect(result.restartCount).toBe(1)
    expect(recorder.restarts).toHaveLength(1)
    expect(recorder.restarts[0]).toMatchObject({ reason: 'runtime-reclaimed', resumedFromCheckpoint: false, resumedFromEpoch: 0 })
    expect(recorder.started).toHaveLength(2)
    expect(harness.world.createdCount()).toBe(2)
    expect(recorder.terminal.endsWith(expectedTrainerLog(30))).toBe(true)
    expect(readFileSync(join(request.workspaceDir, 'esr-history.jsonl'), 'utf8').trim().split('\n')).toHaveLength(30)
    expect(harness.statuses.some((status) => status.guidance?.code === 'runtime-reclaimed')).toBe(true)
    // Only our own (already gone) runtime could have been deleted; nothing was.
    expect(harness.world.deleted).toEqual([])
  })

  it('continues from the last mirrored checkpoint', async () => {
    const harness = createHarness({ timings: { checkpointMirrorMs: MINUTE } })
    harness.world.totalEpochs = 60
    const { promise, recorder, request } = harness.start('job-1')
    await harness.clock.advance(5 * MINUTE)
    harness.world.reclaim()
    const result = await harness.clock.runUntil(promise)

    expect(result.outcome).toBe('completed')
    expect(recorder.restarts[0].resumedFromCheckpoint).toBe(true)
    const resumedFrom = recorder.restarts[0].resumedFromEpoch
    expect(resumedFrom).toBeGreaterThan(20)
    const training = harness.world.cells.filter((cell) => cell.kind === 'training')
    expect(training).toHaveLength(2)
    expect(training[1].kind === 'training' && training[1].resumeCheckpoint).toContain(`epoch=${String(resumedFrom - 1).padStart(4, '0')}.ckpt`)
    expect(recorder.terminal.endsWith(expectedTrainerLog(60, resumedFrom))).toBe(true)
    // The local history is continuous: one record per epoch, no gap and no repeat.
    const epochs = readFileSync(join(request.workspaceDir, 'esr-history.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).epoch)
    expect(epochs).toEqual(Array.from({ length: 60 }, (_, index) => index + 1))
    expect(result.downloadedFiles.filter((file) => file.localPath.endsWith('model.nam'))).toHaveLength(1)
    expect(existsSync(join(request.workspaceDir, 'colab-resume'))).toBe(false)
  })

  it('starts over when continuing from the checkpoint does not work', async () => {
    const harness = createHarness({ timings: { checkpointMirrorMs: MINUTE } })
    harness.world.totalEpochs = 40
    harness.world.resumeExitCode = 1
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(4 * MINUTE)
    harness.world.reclaim()
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(result.exitCode).toBe(0)
    expect(recorder.restarts.map((restart) => restart.resumedFromCheckpoint)).toEqual([true, false])
    expect(harness.world.createdCount()).toBe(2)
    expect(recorder.terminal.endsWith(expectedTrainerLog(40))).toBe(true)
  })

  it('does not report a reconnect while a new runtime is still starting its kernel', async () => {
    const harness = createHarness()
    harness.world.kernelStartFailures = 2
    const { promise } = harness.start('job-1')
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(1)
    const startup = harness.statuses.filter((status) => status.jobId === 'job-1' && status.phase !== 'training')
    expect(startup.some((status) => status.phase === 'starting-runtime')).toBe(true)
    expect(startup.some((status) => status.phase === 'reconnecting')).toBe(false)
    expect(harness.statuses.some((status) => status.message.includes('training keeps running'))).toBe(false)
  })

  it('does not say training keeps running when the link drops before training started', async () => {
    const harness = createHarness()
    const { promise, recorder } = harness.start('job-1')
    recorder.onLog = (message): void => {
      if (message.startsWith('Uploading the capture audio')) {
        harness.world.offline = true
        harness.clock.setTimeout(() => {
          harness.world.offline = false
        }, 20_000)
      }
    }
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    const beforeTraining = harness.statuses.slice(0, harness.statuses.findIndex((status) => status.phase === 'training'))
    expect(beforeTraining.some((status) => status.phase === 'reconnecting')).toBe(true)
    expect(beforeTraining.some((status) => status.message.includes('training keeps running') || (status.guidance?.body.includes('Training keeps running') ?? false))).toBe(false)
  })

  it('notices the loss from the dropped connection while requests to the dead runtime hang', async () => {
    // Real Colab, 2026-12-10: the API said "not found" at once, but reads from the dead
    // runtime hung until their time limits, so waiting for two failed reads took 34 to 60 s.
    const logger = createCapturingLogger()
    const harness = createHarness({ logger })
    harness.world.totalEpochs = 60
    harness.world.deadRuntimesHang = true
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    harness.world.reclaim()
    await harness.clock.advance(5_000)
    expect(recorder.restarts).toHaveLength(1)
    expect(recorder.restarts[0].reason).toBe('runtime-reclaimed')
    expect(logger.lines.some((line) => line.includes('no longer has the runtime whose connection dropped'))).toBe(true)
    // It never claimed that training "keeps running there" on a runtime that is gone.
    expect(harness.statuses.filter((status) => status.phase === 'reconnecting' && status.guidance?.code === 'reconnecting').length).toBeLessThanOrEqual(1)
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(2)
  })

  it('still finds a lost runtime by failed reads when the connection drop is not noticed', async () => {
    const logger = createCapturingLogger()
    const harness = createHarness({ logger })
    harness.world.totalEpochs = 60
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    // Offline at the moment the runtime goes: the question to Colab after the drop gets no answer.
    harness.world.offline = true
    harness.world.reclaim()
    await harness.clock.advance(20_000)
    expect(recorder.restarts).toHaveLength(0)
    harness.world.offline = false
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(recorder.restarts).toHaveLength(1)
    expect(logger.lines.some((line) => line.startsWith('warn Following the training on Colab failed'))).toBe(true)
  })

  it('skips a checkpoint that was replaced between the listing and the download, quietly', async () => {
    const logger = createCapturingLogger()
    const harness = createHarness({ logger, timings: { checkpointMirrorMs: MINUTE } })
    harness.world.totalEpochs = 60
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(90_000)
    // From now on every copy loses the race against the trainer's next save.
    harness.world.vanishingCheckpointDownloads = 100
    await harness.clock.advance(3 * MINUTE)
    expect(harness.statuses.some((status) => status.phase === 'reconnecting')).toBe(false)
    expect(recorder.logs.some((line) => line.includes('dropped'))).toBe(false)
    expect(logger.lines.filter((line) => line.startsWith('warn'))).toEqual([])

    // The copy from the first round is still a complete resume point.
    harness.world.vanishingCheckpointDownloads = 0
    harness.world.reclaim()
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(recorder.restarts[0].resumedFromCheckpoint).toBe(true)
    expect(recorder.restarts[0].resumedFromEpoch).toBeGreaterThan(0)
    expect(recorder.restarts[0].resumedFromEpoch).toBeLessThan(12)
    expect(recorder.terminal.endsWith(expectedTrainerLog(60, recorder.restarts[0].resumedFromEpoch))).toBe(true)
  })

  it('gives up with guidance after too many reclaims', async () => {
    const harness = createHarness({ timings: { maxJobRestarts: 2 } })
    harness.world.totalEpochs = 100
    const { promise } = harness.start('job-1')
    for (let round = 0; round < 3; round += 1) {
      await harness.clock.advance(3 * MINUTE)
      harness.world.reclaim()
    }
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('failed')
    expect(result.guidance?.code).toBe('runtime-reclaimed')
    expect(result.guidance?.severity).toBe('error')
  })

  it('retries a fresh kernel probe and ignores transient status errors during active training', async () => {
    const h = createHarness()
    h.world.kernelProbeFailures = 1
    const { promise, recorder } = h.start('job-1')
    await h.clock.advance(1_999)
    expect(h.world.kernelProbeFailures).toBe(0)
    expect(h.world.cells).toEqual([])
    await h.clock.advance(1)
    expect(recorder.started).toEqual([{ resumed: false, gpu: 'T4' }])
    h.world.kernelProbeFailures = 2
    expect((await h.clock.runUntil(promise)).outcome).toBe('completed')
    expect(h.world.kernelProbeFailures).toBe(0)
    expect(recorder.restarts).toEqual([])
    expect(h.world.cells.filter(cell => cell.kind === 'training')).toHaveLength(1)
  })

  it('replaces a dead kernel on the same runtime', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 30
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    harness.world.killKernels()
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(recorder.restarts[0].reason).toBe('kernel-lost')
    expect(harness.world.createdCount()).toBe(1)
  })
})

describe('session length', () => {
  it('warns before the 12-hour limit and continues on a new runtime when Colab ends the session', async () => {
    const harness = createHarness({ timings: { logPollMs: 30_000, sidecarPollMs: 60_000, checkpointMirrorMs: 10 * MINUTE, kernelCheckMs: 5 * MINUTE } })
    harness.world.epochMs = 10 * MINUTE
    harness.world.totalEpochs = 80
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(11 * 60 * MINUTE + 35 * MINUTE)
    const status = harness.engine.getStatus()
    expect(status.phase).toBe('training')
    expect(status.guidance?.code).toBe('session-limit-approaching')
    expect(status.guidance?.body).toContain('at most 12 hours')

    await harness.clock.advance(25 * MINUTE)
    harness.world.reclaim()
    const result = await harness.clock.runUntil(promise, 24 * 60 * MINUTE, 30_000)
    expect(result.outcome).toBe('completed')
    expect(recorder.restarts[0]).toMatchObject({ reason: 'session-limit', resumedFromCheckpoint: true })
  })

  it('starts a new job on a fresh runtime when the warm one is nearly out of time', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 120 } })
    harness.world.paidAccount()
    await harness.clock.runUntil(harness.start('job-1').promise)
    // The app dies here without a clean quit, so the kept runtime stays on Google.
    // Pro is planned at 12 hours (Google gives no number); the kept runtime is 11 hours old.
    const state = parseState(harness.stateStore.serialized)
    expect(state.runtime).not.toBeNull()
    const old = createHarness({
      clock: harness.clock,
      world: harness.world,
      root: harness.root,
      settings: { keepWarmMinutes: 120 },
      stateStore: new MemoryStateStore(JSON.stringify({ ...state, runtime: { ...state.runtime, startedAt: new Date(harness.clock.now() - 11 * 60 * MINUTE).toISOString() } }))
    })
    await old.engine.whenReady()
    const { promise, recorder } = old.start('job-2')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(recorder.logs.some((line) => line.includes('close to its time limit'))).toBe(true)
    expect(harness.world.createdCount()).toBe(2)
  })

  it('gives only Pro+ the 24-hour session: an 11-hour-old Pro+ runtime is reused', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 120 } })
    harness.world.paidAccount()
    harness.world.tier = 'SUBSCRIPTION_TIER_PRO_PLUS'
    await harness.clock.runUntil(harness.start('job-1').promise)
    // The app dies here without a clean quit, so the kept runtime stays on Google.
    const state = parseState(harness.stateStore.serialized)
    const old = createHarness({
      clock: harness.clock,
      world: harness.world,
      root: harness.root,
      settings: { keepWarmMinutes: 120 },
      stateStore: new MemoryStateStore(JSON.stringify({ ...state, runtime: { ...state.runtime, startedAt: new Date(harness.clock.now() - 11 * 60 * MINUTE).toISOString() } }))
    })
    await old.engine.whenReady()
    expect((await harness.clock.runUntil(old.start('job-2').promise)).outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(1)
  })
})

describe('app restart', () => {
  it.each([undefined, 'old-login'])('does not create or upload when an interrupted run is gone and approval is %s', async uploadSignedInAt => {
    const h = createHarness()
    const run = h.start('old', { resumePending: true, uploadSignedInAt })
    expect((await h.clock.runUntil(run.promise)).outcome).toBe('needs-approval')
    expect(h.world.createRequests).toHaveLength(0)
    expect(h.world.uploads).toHaveLength(0)
  })

  it.each([
    { name: '503 then busy', failures: [503] },
    { name: 'prolonged outage and ambiguous states', failures: [503, 503, 503, 503, 503, 'unknown', 'starting'] }
  ])('preserves a live free GPU through startup kernel probes: $name', async ({ failures }) => {
    const first = createHarness({ settings: { releaseOnQuit: false } })
    const { world, clock, stateStore, tokenStore, root } = first
    world.totalEpochs = 60
    const run = first.start('job-1')
    await clock.advance(MINUTE)
    await first.engine.dispose()
    expect((await run.promise).outcome).toBe('canceled')
    const saved = parseState(stateStore.serialized)
    const uploads = [...world.uploads]
    const trainer = world.aliveRuntimes()[0].trainer
    const start = clock.now()
    const probes: number[] = []
    // Use the production HTTP decoder for the probe, leaving all other operations on FakeColab.
    const client = new JupyterRuntimeClient(new RuntimeConnectionProvider(
      new ColabApiClient(async () => 'fake'), 'runtimes/test',
      { url: 'https://runtime.example.test', token: 'fake', expireTime: new Date(Date.now() + 3_600_000).toISOString() }
    ))
    vi.stubGlobal('fetch', async (url: string): Promise<Response> => {
      expect(url).toBe(`https://runtime.example.test/api/kernels/${saved.runtime?.kernelId}`)
      const reply = failures[probes.length] ?? 'busy'
      probes.push(clock.now() - start)
      return typeof reply === 'number' ? new Response('', { status: reply })
        : new Response(JSON.stringify({ execution_state: reply }))
    })
    const create = world.createTransport
    vi.spyOn(world, 'createTransport').mockImplementation(runtime => {
      const transport = create(runtime)
      const probe = transport.getKernelState
      transport.getKernelState = id => probes.length <= failures.length ? client.getKernelState(id) : probe(id)
      return transport
    })
    const second = createHarness({ world, clock, stateStore, tokenStore, root })
    expect(await second.engine.getResumableJobs()).toEqual(['job-1'])
    const again = second.start('job-1', { resumePending: true, reattachOnly: true, uploadSignedInAt: tokenStore.tokens?.obtainedAt })
    await clock.advance(1_999)
    expect(probes).toEqual([0])
    expect(second.engine.getStatus().phase).toBe('reconnecting')
    expect(again.recorder.started).toEqual([])
    expect(parseState(stateStore.serialized)).toMatchObject({ job: saved.job, runtime: saved.runtime })
    await clock.advance(31_000)
    expect(world.deleted).toEqual([])
    expect(world.aliveRuntimes()[0].trainer).toBe(trainer)
    expect(trainer?.done).toBe(false)
    expect((await clock.runUntil(again.promise)).outcome).toBe('completed')
    expect(probes).toEqual([0, 2_000, 6_000, 14_000, 29_000, 59_000, 89_000, 119_000].slice(0, failures.length + 1))
    expect(again.recorder.started).toEqual([{ resumed: true, gpu: 'T4' }])
    expect(again.recorder.restarts).toEqual([])
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(1)
    expect(world.uploads).toEqual(uploads)
    expect(world.deleted).toEqual([])
    expect(world.createdCount()).toBe(1)
    expect(run.recorder.terminal + again.recorder.terminal).toBe(expectedTrainerLog(60))
  })

  it.each(['alive', 'lost', 'paused', 'legacy', 'dead kernel'])('only follows an existing run during startup recovery: %s', async scenario => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.totalEpochs = 60
    const stateStore = new MemoryStateStore()
    const tokenStore = new MemoryTokenStore(signedInTokens(clock))
    const first = createHarness({ clock, world, stateStore, tokenStore, settings: { releaseOnQuit: false } })
    const run = first.start('job-1')
    await clock.advance(3 * MINUTE)
    const disposing = first.engine.dispose()
    const detached = await clock.runUntil(run.promise)
    await disposing
    expect(detached.outcome).toBe('canceled')
    expect(world.aliveRuntimes()).toHaveLength(1)
    expect(parseState(stateStore.serialized).job?.jobId).toBe('job-1')

    // The app is closed for two minutes; Colab keeps training.
    await clock.advance(2 * MINUTE)
    if (scenario === 'dead kernel') world.killKernels()
    const second = createHarness({ clock, world, stateStore, tokenStore, root: first.root, settings: { releaseOnQuit: false } })
    expect(await second.engine.getResumableJobs()).toEqual(['job-1'])
    const uploads = [...world.uploads]
    const vanished = scenario === 'lost' || scenario === 'paused'
    if (vanished) world.reclaim()
    const uploadSignedInAt = scenario === 'paused' || scenario === 'dead kernel' ? tokenStore.tokens?.obtainedAt
      : scenario === 'legacy' ? undefined : 'previous-sign-in'
    const again = second.start('job-1', { resumePending: true, reattachOnly: true, uploadSignedInAt })
    const result = await clock.runUntil(again.promise)

    if (vanished || scenario === 'dead kernel') {
      expect(result.outcome).toBe(scenario === 'lost' ? 'needs-approval' : 'needs-resume')
      expect(again.recorder.started).toEqual([])
      expect(again.recorder.restarts).toEqual([])
      expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(1)
      expect(world.createRequests).toHaveLength(1)
      expect(world.uploads).toEqual(uploads)
      return
    }
    expect(result.outcome).toBe('completed')
    expect(again.recorder.started).toEqual([{ resumed: true, gpu: 'T4' }])
    expect(world.uploads).toEqual(uploads)
    expect(world.createdCount()).toBe(1)
    expect(world.cells.filter((cell) => cell.kind === 'training')).toHaveLength(1)
    expect(run.recorder.terminal + again.recorder.terminal).toBe(expectedTrainerLog(60))
    expect(readFileSync(join(again.request.workspaceDir, 'esr-history.jsonl'), 'utf8').trim().split('\n')).toHaveLength(60)
    expect(await second.engine.getResumableJobs()).toEqual([])
  })

  it('collects a training that finished while the app was closed', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    const stateStore = new MemoryStateStore()
    const first = createHarness({ clock, world, stateStore, settings: { releaseOnQuit: false } })
    const run = first.start('job-1')
    await clock.advance(MINUTE)
    void first.engine.dispose()
    await clock.runUntil(run.promise)
    await clock.advance(3 * MINUTE)

    world.kernelProbeFailures = 1
    const second = createHarness({ clock, world, stateStore, root: first.root, settings: { releaseOnQuit: false } })
    const again = second.start('job-1', { resumePending: true, reattachOnly: true })
    const result = await clock.runUntil(again.promise)
    expect(result.outcome).toBe('completed')
    expect(world.kernelProbeFailures).toBe(1)
    expect(again.recorder.started).toEqual([{ resumed: true, gpu: 'T4' }])
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(1)
    expect(result.exitCode).toBe(0)
    expect(run.recorder.terminal + again.recorder.terminal).toBe(expectedTrainerLog(10))
    expect(result.downloadedFiles.some((file) => file.localPath.endsWith('model.nam'))).toBe(true)
  })

  it('reports nothing to resume and starts over when Colab took the runtime back meanwhile', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.totalEpochs = 30
    const stateStore = new MemoryStateStore()
    const first = createHarness({ clock, world, stateStore, settings: { releaseOnQuit: false } })
    const run = first.start('job-1')
    await clock.advance(2 * MINUTE)
    void first.engine.dispose()
    await clock.runUntil(run.promise)
    world.reclaim()

    const second = createHarness({ clock, world, stateStore, root: first.root })
    expect(await second.engine.getResumableJobs()).toEqual([])
    const again = second.start('job-1')
    const result = await clock.runUntil(again.promise)
    expect(result.outcome).toBe('completed')
    expect(again.recorder.started).toEqual([{ resumed: false, gpu: 'T4' }])
    expect(again.recorder.terminal).toBe(expectedTrainerLog(30))
    expect(world.createdCount()).toBe(2)
  })

  it('stops a training nobody came back for, then releases the runtime', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.totalEpochs = 500
    const stateStore = new MemoryStateStore()
    const first = createHarness({ clock, world, stateStore, settings: { releaseOnQuit: false } })
    const run = first.start('job-1')
    await clock.advance(2 * MINUTE)
    void first.engine.dispose()
    await clock.runUntil(run.promise)

    const second = createHarness({ clock, world, stateStore, root: first.root })
    await second.engine.whenReady()
    expect(second.engine.getStatus().phase).toBe('keeping-warm')
    await clock.advance(4 * MINUTE)
    expect(world.aliveRuntimes()).toHaveLength(1)
    await clock.advance(2 * MINUTE)
    expect(world.aliveRuntimes()).toHaveLength(0)
    expect(parseState(stateStore.serialized).job).toBeNull()
  })

  it('deletes its own leftover runtimes at startup and nothing else', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.addForeignRuntime('runtimes/users-own-notebook')
    world.addForeignRuntime('runtimes/nam-bot-other-computer')
    world.addForeignRuntime('runtimes/nam-bot-crashed')
    const state = parseState(null)
    state.knownRuntimes = ['runtimes/nam-bot-crashed', 'runtimes/nam-bot-already-gone']
    const harness = createHarness({ clock, world, stateStore: new MemoryStateStore(JSON.stringify(state)) })
    await harness.engine.whenReady()
    expect(world.deleted).toEqual(['runtimes/nam-bot-crashed'])
    expect(world.aliveRuntimes().map((runtime) => runtime.name).sort()).toEqual(['runtimes/nam-bot-other-computer', 'runtimes/users-own-notebook'])
    expect(parseState(harness.stateStore.serialized).knownRuntimes).toEqual([])
  })
})

describe('canceling', () => {
  it('passes cancellation into the transfer and discards late progress on a retained GPU', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    const transport = world.createTransport
    let late = (): void => undefined
    let signal: AbortSignal | undefined
    Object.assign(world, { createTransport: (runtime: Parameters<typeof transport>[0]): ReturnType<typeof transport> => ({
      ...transport(runtime),
      uploadFile: async (_local, _remote, progress, abort) => {
        signal = abort
        return new Promise<void>(resolve => { late = () => { progress?.(1, 1); resolve() } })
      }
    }) })
    const h = createHarness({ clock, world, settings: { releaseOnQuit: false } })
    const run = h.start('cancel')
    await clock.advance(30_000)
    expect(signal?.aborted).toBe(false)
    await clock.runUntil(h.engine.cancelJob('cancel'))
    expect((await run.promise).outcome).toBe('canceled')
    expect(signal?.aborted).toBe(true)
    const before = h.engine.getStatus()
    late()
    await clock.flush()
    expect(h.engine.getStatus()).toEqual(before)
  })

  it.each(['colab', 'both'] as const)('cancels a %s attempt behind slow cleanup before it can upload', async trainingTarget => {
    const harness = createHarness()
    const { clock, engine, world } = harness
    const create = world.api.createRuntimeAndWait
    world.api.createRuntimeAndWait = async (spec, options) => {
      const runtime = await create(spec, options)
      void engine.cancelJob('first')
      return runtime
    }
    let finish = (): void => undefined
    const blocked = new Promise<void>(resolve => { finish = resolve })
    const remove = world.api.deleteRuntime
    world.api.deleteRuntime = async name => {
      await blocked
      await remove(name)
    }
    const first = harness.start('first')
    await clock.advance(31_000)
    expect(world.aliveRuntimes()).toHaveLength(1)
    const cancel = new AbortController()
    const next = harness.start('second', {
      job: { ...harness.request('second').job, trainingTarget }, cancelSignal: cancel.signal
    })
    await clock.flush()
    if (trainingTarget === 'both') cancel.abort()
    else await engine.cancelJob('second')
    expect((await clock.runUntil(next.promise, 1_000)).outcome).toBe('canceled')
    finish()
    expect((await clock.runUntil(first.promise)).outcome).toBe('canceled')
    await clock.advance(MINUTE)
    expect(world.createRequests).toHaveLength(1)
    expect(world.uploads).toEqual([])
    expect(next.recorder.started).toEqual([])
    expect(world.aliveRuntimes()).toEqual([])
  })

  it('keeps ownership when canceling during allocation and releases the late GPU', async () => {
    const harness = createHarness()
    harness.world.createDelayMs = 30_000
    const { promise } = harness.start('job-1')
    await harness.clock.advance(5_000)
    expect(harness.engine.getStatus().phase).toBe('requesting-runtime')
    const canceling = harness.engine.cancelJob('job-1')
    const result = await harness.clock.runUntil(promise, 5_000)
    await canceling
    expect(result.outcome).toBe('canceled')
    const name = harness.world.createRequests[0].name
    expect(parseState(harness.stateStore.serialized).pendingCreate?.name).toBe(name)
    expect(harness.world.deleted).toEqual([])
    expect(harness.engine.getStatus().message).toContain('unconfirmed')
    expect((await harness.clock.runUntil(harness.start('next').promise)).outcome).toBe('failed')
    expect(harness.world.createRequests).toHaveLength(1)
    await harness.clock.advance(26_000)
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
    await harness.clock.advance(MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.world.deleted).toEqual([name])
    expect(harness.world.uploads).toEqual([])
    expect(harness.engine.getStatus().phase).toBe('idle')
    expect(parseState(harness.stateStore.serialized).knownRuntimes).toEqual([])
  })

  it.each([true, false])('recovers a still-invisible allocation after exit (release on quit: %s)', async releaseOnQuit => {
    const first = createHarness({ settings: { releaseOnQuit } })
    const { clock, world } = first
    world.createDelayMs = 2 * MINUTE
    world.addForeignRuntime('runtimes/nam-bot-another-computer')
    const job = first.start('pending')
    await clock.advance(5_000)
    const name = world.createRequests[0].name
    const snapshot = parseState(first.stateStore.serialized)
    expect(snapshot.pendingCreate).toMatchObject({ name, observed: false })
    expect(snapshot.pendingCreate?.operation).toMatch(/^operations\//)
    await clock.runUntil(first.engine.dispose(), 5_000)
    expect((await job.promise).outcome).toBe('canceled')
    const stateStore = new MemoryStateStore(first.stateStore.serialized)
    const second = createHarness({ clock, world, stateStore })
    await second.engine.whenReady()
    await clock.advance(MINUTE)
    expect(parseState(stateStore.serialized).knownRuntimes).toEqual([name])
    expect(world.deleted).toEqual([])
    await clock.advance(2 * MINUTE)
    expect(world.deleted).toEqual([name])
    expect(world.aliveRuntimes().map(runtime => runtime.name)).toEqual(['runtimes/nam-bot-another-computer'])
    expect(parseState(stateStore.serialized).pendingCreate).toBeNull()
    expect(world.uploads).toEqual([])
  })

  it('does not mistake an early 404 or an acknowledged delete for confirmed release after a crash', async () => {
    const first = createHarness()
    const { clock, world } = first
    world.createDelayMs = 30_000
    const run = first.start('pending')
    await clock.advance(1_000)
    const state = parseState(first.stateStore.serialized)
    if (!state.pendingCreate) throw new Error('Expected a persisted request')
    state.pendingCreate.operation = null // Interrupted before the response with the operation ID.
    await clock.runUntil(first.engine.dispose())
    await run.promise
    const stateStore = new MemoryStateStore(JSON.stringify(state))
    const second = createHarness({ clock, world, stateStore })
    await second.engine.whenReady()
    expect(parseState(stateStore.serialized).pendingCreate).toMatchObject({ ...state.pendingCreate, firstMissingAt: clock.now() })
    const remove = world.api.deleteRuntime
    world.api.deleteRuntime = async () => undefined
    await clock.advance(MINUTE)
    expect(parseState(stateStore.serialized).pendingCreate?.observed).toBe(true)
    expect(world.aliveRuntimes()).toHaveLength(1)
    world.api.deleteRuntime = remove
    await clock.advance(2 * MINUTE)
    expect(world.deleted).toEqual([state.pendingCreate.name])
    expect(parseState(stateStore.serialized).pendingCreate).toBeNull()
  })

  it('does not request a GPU if it cannot persist ownership first', async () => {
    const harness = createHarness()
    harness.stateStore.save = () => { throw new Error('Disk full') }
    const result = await harness.clock.runUntil(harness.start('unsafe').promise)
    expect(result.outcome).toBe('failed')
    expect(result.message).toContain('No GPU was requested')
    expect(harness.world.createRequests).toHaveLength(0)
  })

  it('retains a canceled create through sign-out and waits for its original account to clean up', async () => {
    const clock = new FakeClock()
    const tokenStore = new MemoryTokenStore({
      ...signedInTokens(clock),
      account: { email: 'owner@example.test', tier: 'pro', signedInAt: new Date(clock.now()).toISOString() }
    })
    const { engine, world, stateStore, start, fakeAuth } = createHarness({ clock, tokenStore })
    world.createDelayMs = 30_000
    const run = start('owner')
    await clock.advance(5_000)
    const name = world.createRequests[0].name
    await clock.runUntil(engine.signOut(), 5_000)
    expect((await run.promise).outcome).toBe('canceled')
    await clock.advance(MINUTE)
    const signIn = async (email: string): Promise<void> => {
      const result = engine.signIn()
      await clock.flush()
      fakeAuth.completeSignIn(email)
      await result
      await engine.whenReady()
    }
    await signIn('other@example.test')
    expect(world.deleted).toEqual([])
    expect(parseState(stateStore.serialized).pendingCreate?.name).toBe(name)
    await engine.signOut()
    await signIn('owner@example.test')
    expect(world.deleted).toEqual([name])
    expect(parseState(stateStore.serialized).knownRuntimes).toEqual([])
  })

  it('unblocks an indeterminate missing create only after repeated misses and tracks its ID across restart', async () => {
    const h = createHarness()
    const { clock, world, stateStore } = h
    const create = world.api.createRuntimeAndWait
    world.api.createRuntimeAndWait = async (_spec, options) => {
      options?.beforeSubmit?.()
      throw new TypeError('fetch failed')
    }
    expect((await clock.runUntil(h.start('lost').promise)).outcome).toBe('failed')
    const pending = parseState(stateStore.serialized).pendingCreate
    if (!pending) throw new Error('Missing allocation record')
    await clock.advance(14 * MINUTE)
    expect(h.engine.getStatus().cleanupPending).toBe(true)
    await clock.advance(5 * MINUTE)
    expect(parseState(stateStore.serialized).lateCreates).toMatchObject([{ name: pending.name }])
    expect(h.engine.getStatus().cleanupPending).toBeFalsy()
    await clock.runUntil(h.engine.dispose())
    world.api.createRuntimeAndWait = create
    world.addForeignRuntime(pending.name)
    world.addForeignRuntime('runtimes/elsewhere')
    const second = createHarness({ clock, world, stateStore })
    await second.engine.whenReady()
    expect(world.deleted).toEqual([pending.name])
    expect(parseState(stateStore.load()).createTimes).toEqual([clock.now()])
    expect((await clock.runUntil(second.start('next').promise)).outcome).toBe('completed')
    expect(world.createdCount()).toBe(1)
  })

  it('does not leave a pending allocation if stopped before the POST', async () => {
    const h = createHarness()
    h.world.api.createRuntimeAndWait = async () => { throw new Error('Token unavailable before submission') }
    expect((await h.clock.runUntil(h.start('before-post').promise)).outcome).toBe('failed')
    expect(parseState(h.stateStore.serialized).pendingCreate).toBeNull()
    expect(h.engine.getStatus().cleanupPending).toBeFalsy()
  })

  it.each(lateRefusals)('remembers a late $kind refusal across restart', async ({ code, message, kind }) => {
    const harness = createHarness()
    const { clock, world, engine, stateStore } = harness
    const create = world.api.createRuntimeAndWait
    world.api.createRuntimeAndWait = async (_spec, options) => {
      const pending = { name: 'operations/request', done: false, response: null, error: null }
      options?.onOperation?.(pending)
      world.operations.set(pending.name, pending)
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('Stopped'))))
    }
    const run = harness.start('refused')
    await clock.flush()
    await engine.cancelJob('refused')
    expect((await run.promise).outcome).toBe('canceled')
    world.operations.set('operations/request', {
      name: 'operations/request', done: true, response: null, error: { code, message, details: [] }
    })
    // Simulate the app restarting before Google returns the late refusal.
    const snapshot = new MemoryStateStore(stateStore.serialized)
    await clock.runUntil(engine.dispose())
    world.api.createRuntimeAndWait = create
    const second = createHarness({ clock, world, stateStore: snapshot })
    await second.engine.whenReady()
    expect(world.deleted).toEqual([])
    expect(parseState(snapshot.serialized).pendingCreate).toBeNull()
    const next = second.start('next')
    await clock.advance(14 * MINUTE)
    expect(world.createRequests).toHaveLength(0)
    if (kind === 'blocked') {
      expect((await clock.runUntil(next.promise)).message).toContain('blocked')
      expect(world.createRequests).toHaveLength(0)
    } else {
      expect(parseState(snapshot.serialized).refusal?.kind).toBe(kind)
      expect((await clock.runUntil(next.promise)).outcome).toBe('completed')
      expect(world.createdCount()).toBe(1)
    }
  })

  it('while waiting in line: stops waiting and creates nothing', async () => {
    const harness = createHarness()
    harness.world.refuse(QUOTA_REFUSAL)
    const { promise } = harness.start('job-1')
    await harness.clock.advance(5 * MINUTE)
    const canceling = harness.engine.cancelJob('job-1')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    await canceling
    expect(harness.world.createRequests).toHaveLength(1)
    await harness.clock.advance(60 * MINUTE)
    expect(harness.world.createRequests).toHaveLength(1)
    expect(harness.clock.pendingTimers()).toBe(0)
  })

  it('while preparing: nothing is left running and the runtime is released', async () => {
    const harness = createHarness()
    const { promise, recorder } = harness.start('job-1')
    recorder.onLog = (message): void => {
      if (message.startsWith('Uploading the capture audio')) void harness.engine.cancelJob('job-1')
    }
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('canceled')
    expect(harness.world.cells.some((cell) => cell.kind === 'training')).toBe(false)
    await harness.clock.advance(MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('while training: interrupts the trainer and keeps the runtime for the next job', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    const canceling = harness.engine.cancelJob('job-1')
    const result = await harness.clock.runUntil(promise)
    await canceling
    expect(result.outcome).toBe('canceled')
    const runtime = harness.world.aliveRuntimes()[0]
    expect(runtime.trainer?.done).toBe(true)
    expect([...runtime.kernels.values()].every((kernel) => !kernel.busy)).toBe(true)
    expect(harness.engine.getStatus().phase).toBe('keeping-warm')

    harness.world.totalEpochs = 5
    expect((await harness.clock.runUntil(harness.start('job-2').promise)).outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(1)
  })

  it('while training with a trainer that ignores the interrupt: replaces the kernel', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    harness.world.ignoreInterrupt = true
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    harness.world.kernelProbeFailures = 1
    void harness.engine.cancelJob('job-1')
    await harness.clock.advance(2_000)
    expect(harness.world.kernelProbeFailures).toBe(0)
    expect(harness.world.aliveRuntimes()[0].kernels.size).toBe(1)
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    expect(harness.world.aliveRuntimes()[0].kernels.size).toBe(0)
    harness.world.totalEpochs = 3
    expect((await harness.clock.runUntil(harness.start('job-2').promise)).outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(1)
  })

  it('while reconnecting: ends the job without waiting for the network', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    const { promise } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    harness.world.offline = true
    await harness.clock.advance(MINUTE)
    expect(harness.engine.getStatus().phase).toBe('reconnecting')
    void harness.engine.cancelJob('job-1')
    expect((await harness.clock.runUntil(promise, 5 * MINUTE)).outcome).toBe('canceled')
  })

  it('while downloading: ends as canceled', async () => {
    const harness = createHarness()
    const { promise, recorder } = harness.start('job-1')
    recorder.onLog = (message): void => {
      if (message.startsWith('Downloading the model')) void harness.engine.cancelJob('job-1')
    }
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
  })

  it('is a harmless no-op for an unknown or finished job', async () => {
    const harness = createHarness()
    await harness.engine.cancelJob('never-ran')
    const result = await harness.clock.runUntil(harness.start('job-1').promise)
    await harness.engine.cancelJob('job-1')
    expect(result.outcome).toBe('completed')
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
  })

  it('releaseRuntime during training cancels the job and leaves no runtime', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    const releasing = harness.engine.releaseRuntime()
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    await harness.clock.runUntil(releasing)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.engine.getStatus().phase).toBe('idle')
  })

  it('lets the next job wait for a cancel that is still letting go of the kernel', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    harness.world.ignoreInterrupt = true
    const first = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    void harness.engine.cancelJob('job-1')
    // The queue does not wait for the cancel to finish before handing over the next job.
    harness.world.totalEpochs = 4
    const second = harness.start('job-2')
    expect((await harness.clock.runUntil(first.promise)).outcome).toBe('canceled')
    const result = await harness.clock.runUntil(second.promise)
    expect(result.outcome).toBe('completed')
    expect(second.recorder.terminal).toBe(expectedTrainerLog(4))
    expect(harness.world.createdCount()).toBe(1)
  })

  it('rejects a second job while one is running', async () => {
    const harness = createHarness()
    const { promise } = harness.start('job-1')
    await expect(harness.engine.runJob(harness.request('job-2'), createRecorder().handlers)).rejects.toThrow('already running')
    await harness.clock.runUntil(promise)
  })
})

describe('sign-in and tokens', () => {
  it('refreshes an expired access token once and keeps training', async () => {
    const clock = new FakeClock()
    const harness = createHarness({ clock, tokenStore: new MemoryTokenStore(signedInTokens(clock, -1_000)) })
    const result = await clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('completed')
    expect(harness.fakeAuth.refreshes).toBe(1)
    expect(harness.tokenStore.tokens?.accessToken).toBe('access-1')
  })

  it('retries an API call once with a fresh token after HTTP 401', async () => {
    const harness = createHarness()
    await harness.engine.whenReady()
    await harness.clock.flush()
    harness.world.unauthorizedCalls = 1
    const options = await harness.engine.listGpuOptions()
    expect(options.map((option) => option.id)).toEqual(['auto', 'T4'])
    expect(harness.fakeAuth.refreshes).toBe(1)
  })

  it('fails the job with reauth guidance when Google rejects the refresh token', async () => {
    const clock = new FakeClock()
    const harness = createHarness({ clock, tokenStore: new MemoryTokenStore(signedInTokens(clock, -1_000)), refreshMode: 'invalid_grant' })
    const result = await clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('failed')
    expect(result.guidance?.code).toBe('reauth-required')
    expect(harness.engine.getAuthState()).toMatchObject({ status: 'error', needsReauth: true })
    expect(harness.world.createRequests).toHaveLength(0)
  })

  it('preserves the unverified assignment when authentication fails mid-training', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 100
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    harness.fakeAuth.refreshMode = 'invalid_grant'
    harness.world.unauthorizedCalls = Number.POSITIVE_INFINITY
    harness.world.reclaim()
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('needs-approval')
    expect(parseState(harness.stateStore.load()).job).toMatchObject({ jobId: 'job-1', awaitingReauth: true })
    expect(result.guidance?.code).toBe('reauth-required')
    expect(harness.engine.getAuthState()).toMatchObject({ status: 'error', needsReauth: true })
  })

  it('signs in, reads the plan and lists GPUs with auto first', async () => {
    const harness = createHarness({ signedIn: false })
    harness.world.paidAccount()
    expect(harness.engine.getAuthState()).toEqual({ status: 'signed-out' })
    expect(await harness.engine.listGpuOptions()).toEqual([{ id: 'auto', label: 'Automatic (recommended)', computeUnitsPerHour: null, eligible: true }])

    const states: string[] = []
    harness.engine.onAuthState((state) => states.push(state.status))
    const signIn = harness.engine.signIn()
    await harness.clock.flush()
    expect(harness.engine.getAuthState().status).toBe('signing-in')
    harness.fakeAuth.completeSignIn('user@example.com')
    const state = await signIn
    expect(state).toMatchObject({ status: 'signed-in', account: { email: 'user@example.com', tier: 'pro' } })
    expect(states).toEqual(['signing-in', 'signed-in', 'signed-in'])
    expect(harness.tokenStore.tokens?.account?.tier).toBe('pro')

    const options = await harness.engine.listGpuOptions()
    expect(options[0]).toEqual({ id: 'auto', label: 'Automatic (recommended)', computeUnitsPerHour: 2.73, eligible: true })
    expect(options.map((option) => option.id)).toEqual(['auto', 'T4', 'T4-highmem', 'L4', 'A100'])
  })

  it('cancels a sign-in and goes back to signed out', async () => {
    const harness = createHarness({ signedIn: false })
    const signIn = harness.engine.signIn()
    await harness.clock.flush()
    harness.engine.cancelSignIn()
    expect(await signIn).toEqual({ status: 'signed-out' })
    expect(harness.tokenStore.tokens).toBeNull()
  })

  it('signs out: releases the runtime, revokes and forgets the tokens', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 30 } })
    harness.world.paidAccount()
    await harness.clock.runUntil(harness.start('job-1').promise)
    await harness.clock.runUntil(harness.engine.signOut())
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.fakeAuth.revoked).toEqual(['refresh-1'])
    expect(harness.tokenStore.tokens).toBeNull()
    // Only the time of the recent GPU request stays, so signing in again cannot ask too often.
    expect(parseState(harness.stateStore.serialized)).toMatchObject({ runtime: null, job: null, knownRuntimes: [], refusal: null, blockedAt: null })
    expect(harness.engine.getAuthState()).toEqual({ status: 'signed-out' })
  })
})

describe('no GPU left assigned unnoticed', () => {
  /** A paid account with a GPU kept ready when the app dies: no clean quit, so the runtime stays on Google. */
  async function dieWithWarmPaidRuntime(): Promise<{ clock: FakeClock; world: FakeColab; stateStore: MemoryStateStore; tokenStore: MemoryTokenStore; root: string }> {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.paidAccount()
    const tokenStore = new MemoryTokenStore(signedInTokens(clock))
    const first = createHarness({ clock, world, tokenStore, settings: { keepWarmMinutes: 120 } })
    await clock.runUntil(first.start('job-1').promise)
    expect(world.aliveRuntimes()).toHaveLength(1)
    // What the dead app left on disk; its own engine plays no further part.
    return { clock, world, stateStore: new MemoryStateStore(first.stateStore.serialized), tokenStore, root: first.root }
  }

  it('looks again for the saved runtime when Colab could not be reached at startup, then releases it', async () => {
    const { clock, world, stateStore, tokenStore, root } = await dieWithWarmPaidRuntime()
    world.offline = true
    const second = createHarness({ clock, world, stateStore, tokenStore, root, settings: { releaseOnQuit: false, keepWarmMinutes: 10 } })
    await second.engine.whenReady()
    expect(second.engine.getStatus().runtime).toBeNull()

    await clock.advance(MINUTE + 1_000)
    expect(second.engine.getStatus().runtime).toBeNull()
    world.offline = false
    await clock.advance(2 * MINUTE + 1_000)
    expect(second.engine.getStatus().phase).toBe('keeping-warm')
    expect(second.engine.getStatus().runtime?.gpu).toBe('L4')

    await clock.advance(11 * MINUTE)
    expect(world.aliveRuntimes()).toHaveLength(0)
    expect(second.engine.getStatus().phase).toBe('idle')
    // Nothing is left to look for, so nothing keeps polling.
    const pending = clock.pendingTimers()
    await clock.advance(30 * MINUTE)
    expect(clock.pendingTimers()).toBe(pending)
  })

  it('keeps trying to release a runtime whose deletion failed, without an app restart', async () => {
    const harness = createHarness()
    await harness.clock.runUntil(harness.start('job-1').promise)
    harness.world.offline = true
    await harness.clock.advance(45_000)
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
    expect(harness.engine.getStatus().message).toContain('could not confirm')

    harness.world.offline = false
    await harness.clock.advance(MINUTE + 1_000)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(parseState(harness.stateStore.serialized).knownRuntimes).toEqual([])
  })

  it('never takes the runtime a creation request is out for as a leftover', async () => {
    const harness = createHarness()
    harness.world.createDelayMs = 3 * MINUTE
    const { promise } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    const requested = harness.world.createRequests[0].name
    // A new sign-in looks for leftover runtimes while Colab is still creating this one.
    const signingIn = harness.engine.signIn()
    await harness.clock.flush()
    harness.fakeAuth.completeSignIn('user@example.com')
    expect((await signingIn).status).toBe('signed-in')
    await harness.engine.whenReady()
    expect(parseState(harness.stateStore.serialized).knownRuntimes).toContain(requested)

    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(harness.world.deleted).toEqual([])
    expect(harness.world.createdCount()).toBe(1)
  })

  it('removes a crash leftover it could not reach at startup once the running job has ended', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.addForeignRuntime('runtimes/nam-bot-stale')
    const state = parseState(null)
    state.knownRuntimes = ['runtimes/nam-bot-stale']
    world.offline = true
    const harness = createHarness({ clock, world, stateStore: new MemoryStateStore(JSON.stringify(state)) })
    await harness.engine.whenReady()
    world.offline = false
    world.totalEpochs = 40
    const result = await clock.runUntil(harness.start('job-1').promise)
    expect(result.outcome).toBe('completed')
    // Left alone while the job ran: only the job's own runtime work happened.
    expect(world.deleted).toEqual([])
    await clock.advance(2 * MINUTE)
    expect(world.deleted).toContain('runtimes/nam-bot-stale')
    expect(world.aliveRuntimes()).toHaveLength(0)
  })

  it('releases a kept-ready GPU when Colab training is turned off', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 60 } })
    harness.world.paidAccount()
    await harness.clock.runUntil(harness.start('job-1').promise)
    await harness.clock.advance(2 * MINUTE)
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
    harness.engine.updateSettings({ enabled: false, trainingLocation: 'local', preferredGpu: 'auto', keepWarmMinutes: 60, maxQueueWaitMinutes: 0, fallbackToLocal: false, releaseOnQuit: true })
    await harness.clock.advance(10_000)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('releases an idle GPU on quit on any plan, even with "release on quit" off', async () => {
    for (const paid of [false, true]) {
      const harness = createHarness({ settings: { releaseOnQuit: false, keepWarmMinutes: 30 } })
      if (paid) harness.world.paidAccount()
      await harness.clock.runUntil(harness.start('job-1').promise)
      expect(harness.engine.getStatus().phase).toBe('keeping-warm')
      expect(harness.world.aliveRuntimes()).toHaveLength(1)
      await harness.clock.runUntil(harness.engine.dispose())
      expect(harness.world.aliveRuntimes()).toHaveLength(0)
      expect(parseState(harness.stateStore.serialized).runtime).toBeNull()
    }
  })

  it('releases a GPU that was still being prepared on quit with "release on quit" off: nothing trains on it yet', async () => {
    const harness = createHarness({ settings: { releaseOnQuit: false } })
    harness.world.paidAccount()
    const { promise, recorder } = harness.start('job-1')
    let disposing: Promise<void> | null = null
    recorder.onLog = (message): void => {
      if (message.startsWith('Uploading the capture audio')) disposing = harness.engine.dispose()
    }
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    await harness.clock.runUntil(disposing ?? Promise.resolve())
    expect(harness.world.cells.some((cell) => cell.kind === 'training')).toBe(false)
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('keeps a GPU that is training on quit with "release on quit" off', async () => {
    const harness = createHarness({ settings: { releaseOnQuit: false } })
    harness.world.paidAccount()
    harness.world.totalEpochs = 200
    const { promise } = harness.start('job-1')
    await harness.clock.advance(3 * MINUTE)
    const disposing = harness.engine.dispose()
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    await disposing
    expect(harness.world.deleted).toEqual([])
    expect(harness.world.aliveRuntimes()[0]?.trainer?.done).toBe(false)
    expect(parseState(harness.stateStore.serialized).job?.jobId).toBe('job-1')
  })

  it('finishes a stop the user asked for before quitting, instead of leaving the training running', async () => {
    const harness = createHarness({ settings: { releaseOnQuit: false } })
    harness.world.totalEpochs = 200
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    void harness.engine.cancelJob('job-1')
    const disposing = harness.engine.dispose()
    expect((await harness.clock.runUntil(promise)).outcome).toBe('canceled')
    await harness.clock.runUntil(disposing)
    expect(parseState(harness.stateStore.serialized).job).toBeNull()
    expect(harness.world.cells.filter((cell) => cell.kind === 'training')).toHaveLength(1)
    // The trainer was interrupted, and the idle free GPU was given back.
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
  })

  it('remembers a GPU it could not release at sign-out and releases it at the next sign-in', async () => {
    const harness = createHarness({ settings: { keepWarmMinutes: 30 } })
    harness.world.paidAccount()
    await harness.clock.runUntil(harness.start('job-1').promise)
    harness.world.offline = true
    await harness.clock.runUntil(harness.engine.signOut())
    expect(harness.world.aliveRuntimes()).toHaveLength(1)
    expect(harness.engine.getStatus().phase).toBe('error')
    expect(harness.engine.getStatus().message).toContain('could not confirm')
    expect(parseState(harness.stateStore.serialized).knownRuntimes).toHaveLength(1)

    harness.world.offline = false
    const signingIn = harness.engine.signIn()
    await harness.clock.flush()
    harness.fakeAuth.completeSignIn('user@example.com')
    await signingIn
    await harness.engine.whenReady()
    expect(harness.world.aliveRuntimes()).toHaveLength(0)
    expect(harness.engine.getStatus().phase).toBe('idle')
    expect(harness.engine.getStatus().message).toBe('No Colab GPU is in use.')
  })

  it('stops showing an expired sign-in as a problem once the user has signed in again', async () => {
    const clock = new FakeClock()
    const harness = createHarness({ clock, tokenStore: new MemoryTokenStore(signedInTokens(clock, -1_000)), refreshMode: 'invalid_grant' })
    const result = await clock.runUntil(harness.start('job-1').promise)
    expect(result.guidance?.code).toBe('reauth-required')
    expect(harness.engine.getStatus().phase).toBe('error')

    harness.fakeAuth.refreshMode = 'ok'
    const signingIn = harness.engine.signIn()
    await harness.clock.flush()
    harness.fakeAuth.completeSignIn('user@example.com')
    await signingIn
    await harness.engine.whenReady()
    expect(harness.engine.getStatus()).toMatchObject({ phase: 'idle', guidance: null })
  })

  it('stops a training left from before a restart as soon as its job is canceled', async () => {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.totalEpochs = 500
    const stateStore = new MemoryStateStore()
    const first = createHarness({ clock, world, stateStore, settings: { releaseOnQuit: false } })
    const run = first.start('job-1')
    await clock.advance(2 * MINUTE)
    void first.engine.dispose()
    await clock.runUntil(run.promise)

    const second = createHarness({ clock, world, stateStore, root: first.root })
    await second.engine.whenReady()
    // The queue calls this when the interrupted job is removed or was being stopped.
    await clock.runUntil(second.engine.cancelJob('job-1'))
    expect(world.aliveRuntimes()[0]?.trainer?.done).toBe(true)
    expect(parseState(stateStore.serialized).job).toBeNull()
    expect(await second.engine.getResumableJobs()).toEqual([])
    await clock.advance(31_000)
    expect(world.aliveRuntimes()).toHaveLength(0)
  })
})
describe('a connection that stalls', () => {
  it('counts a request that gets no answer in time as a dropped connection, then catches up without losing output', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 60
    const { promise, recorder } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    harness.world.stalled = true
    harness.world.stallTimeouts = { control: 15_000, other: 20_000 }
    await harness.clock.advance(2 * MINUTE)
    expect(harness.engine.getStatus().phase).toBe('reconnecting')

    harness.world.stalled = false
    const result = await harness.clock.runUntil(promise)
    expect(result.outcome).toBe('completed')
    expect(result.restartCount).toBe(0)
    expect(recorder.terminal).toBe(expectedTrainerLog(60))
    expect(harness.world.createdCount()).toBe(1)
  })

  it('cancels at once while a request is still out, without waiting for it to give up', async () => {
    const harness = createHarness()
    harness.world.totalEpochs = 500
    const { promise } = harness.start('job-1')
    await harness.clock.advance(2 * MINUTE)
    // A log read is out and would only give up after ten minutes.
    harness.world.stalled = true
    harness.world.stallTimeouts = { control: 15_000, other: 10 * MINUTE }
    await harness.clock.advance(10_000)
    const canceledAt = harness.clock.now()
    void harness.engine.cancelJob('job-1')
    const result = await harness.clock.runUntil(promise, 2 * MINUTE)
    expect(result.outcome).toBe('canceled')
    // Only the short stop request to the kernel was waited for.
    expect(harness.clock.now() - canceledAt).toBeLessThanOrEqual(20_000)
  })

  it('cancels at once while a capture upload is stalled', async () => {
    const harness = createHarness()
    const { promise, recorder } = harness.start('job-1')
    recorder.onLog = (message): void => {
      if (message.startsWith('Uploading the capture audio')) {
        harness.world.stalled = true
        harness.world.stallTimeouts = { control: 15_000, other: 5 * MINUTE }
      }
    }
    await harness.clock.advance(30_000)
    expect(harness.engine.getStatus().phase).toBe('preparing')
    const canceledAt = harness.clock.now()
    void harness.engine.cancelJob('job-1')
    const result = await harness.clock.runUntil(promise, 2 * MINUTE)
    expect(result.outcome).toBe('canceled')
    expect(harness.clock.now() - canceledAt).toBeLessThanOrEqual(20_000)
    expect(harness.world.cells.some((cell) => cell.kind === 'training')).toBe(false)
  })
})

describe('waiting out a refusal across sign-out and sign-in', () => {
  async function signIn(harness: Harness, email?: string): Promise<void> {
    const signingIn = harness.engine.signIn()
    await harness.clock.flush()
    harness.fakeAuth.completeSignIn(email)
    expect((await signingIn).status).toBe('signed-in')
    await harness.engine.whenReady()
  }

  /** Signed in as first@example.com, refused a GPU a minute ago, then signed out. */
  async function refusedThenSignedOut(): Promise<Harness> {
    const harness = createHarness({ signedIn: false })
    await signIn(harness, 'first@example.com')
    harness.world.refuse(QUOTA_REFUSAL, 1)
    const { promise } = harness.start('job-1')
    await harness.clock.advance(MINUTE)
    expect(harness.world.createRequests).toHaveLength(1)
    void harness.engine.cancelJob('job-1')
    await harness.clock.runUntil(promise)
    await harness.clock.runUntil(harness.engine.signOut())
    return harness
  }

  it('does not ask Google again early for the same account', async () => {
    const harness = await refusedThenSignedOut()
    expect(harness.stateStore.serialized).not.toContain('first@example.com')
    await signIn(harness, 'First@Example.com')
    const { promise } = harness.start('job-2')
    await harness.clock.advance(10 * MINUTE)
    expect(harness.world.createRequests).toHaveLength(1)
    expect(harness.engine.getStatus().phase).toBe('waiting-for-capacity')
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(createTimes(harness)[1]).toBeGreaterThanOrEqual(15 * MINUTE)
  })

  it('starts clean for a different account', async () => {
    const harness = await refusedThenSignedOut()
    await signIn(harness, 'second@example.com')
    const { promise } = harness.start('job-2')
    await harness.clock.advance(MINUTE)
    expect(harness.world.createRequests).toHaveLength(2)
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
  })

  it('keeps waiting when Google gives no address to tell the accounts apart', async () => {
    const harness = await refusedThenSignedOut()
    await signIn(harness)
    const { promise } = harness.start('job-2')
    await harness.clock.advance(10 * MINUTE)
    expect(harness.world.createRequests).toHaveLength(1)
    void harness.engine.cancelJob('job-2')
    await harness.clock.runUntil(promise)
  })

  it('keeps the pause after several GPU requests in a short time', async () => {
    const harness = createHarness({ signedIn: false })
    await signIn(harness, 'first@example.com')
    harness.world.totalEpochs = 1
    for (const jobId of ['job-1', 'job-2', 'job-3']) {
      await harness.clock.runUntil(harness.start(jobId).promise)
      await harness.clock.runUntil(harness.engine.releaseRuntime())
    }
    expect(harness.world.createdCount()).toBe(3)
    await harness.clock.runUntil(harness.engine.signOut())
    await signIn(harness, 'first@example.com')
    const { promise } = harness.start('job-4')
    await harness.clock.advance(MINUTE)
    expect(harness.world.createdCount()).toBe(3)
    expect((await harness.clock.runUntil(promise)).outcome).toBe('completed')
    expect(harness.world.createdCount()).toBe(4)
  })
})
