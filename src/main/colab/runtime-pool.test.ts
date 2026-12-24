import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COLAB_FEATURES } from '../../shared/colab-features'
import { DEFAULT_COLAB_SETTINGS, effectiveColabLimit, type ColabSettings } from '../types/colab'
import { ColabApiError } from './colab-api'
import type { ColabRuntimePool } from './runtime-pool'
import { parsePool } from './session-state'
import { FakeClock, FakeColab } from './testing/fake-colab'
import { createHarness, type Harness, MemoryStateStore, MemoryTokenStore, removeTestFolders, signedInTokens } from './testing/harness'

interface Simulation extends Harness<ColabRuntimePool> {
  settings: ColabSettings
}

function simulation(): Simulation {
  const clock = new FakeClock()
  const world = new FakeColab(clock)
  world.paidAccount()
  const signedInAt = new Date(clock.now()).toISOString()
  const tokenStore = new MemoryTokenStore({ ...signedInTokens(clock),
    account: { email: 'first@example.test', tier: 'pro', signedInAt } })
  const settings: ColabSettings = { ...DEFAULT_COLAB_SETTINGS, enabled: true, trainingLocation: 'colab',
    maxSimultaneousJobs: 2, parallelSignedInAt: signedInAt }
  const h = createHarness({ pool: true, clock, world, tokenStore, settings, timings: { checkpointMirrorMs: 15_000 } })
  return { ...h, settings }
}

beforeEach(() => { COLAB_FEATURES.parallelJobs = true })
afterEach(() => { COLAB_FEATURES.parallelJobs = false })
afterEach(removeTestFolders)

async function twoRunning(): Promise<Simulation & { runs: ReturnType<Simulation['start']>[] }> {
  const h = simulation()
  const first = h.start('a')
  await h.clock.advance(10_000)
  const second = h.start('b')
  await h.clock.advance(10_000)
  expect(h.world.aliveRuntimes().filter(runtime => runtime.trainer && !runtime.trainer.done)).toHaveLength(2)
  return { ...h, runs: [first, second] }
}

describe('paid GPU handoff', () => {
  it('keeps one GPU ready for the next job when slot 0 finishes ten seconds before slot 1', async () => {
    const { clock, engine, world, runs, start } = await twoRunning()
    await clock.runUntil(Promise.all(runs.map(run => run.promise)))
    await clock.advance(31_000)
    expect(world.aliveRuntimes()).toHaveLength(1)
    expect((await clock.runUntil(start('next').promise)).outcome).toBe('completed')
    expect(world.createdCount()).toBe(2)
    expect(world.cells.filter(cell => cell.kind === 'install')).toHaveLength(2)
    await engine.dispose()
  })

  it.each([[0, 1], [1, 1], [0, 40_000], [1, 40_000]])(
    'releases slot %i after grace and retains the GPU finishing %i ms later until expiry', async (first, gap) => {
      const { clock, engine, world, start } = simulation()
      // Delay only A's training cell to let B finish first on the same two runtimes.
      if (first === 1) world.beforeTrainingOpen = async (): Promise<void> => {
        world.beforeTrainingOpen = undefined
        await new Promise<void>(resolve => clock.setTimeout(resolve, 2 * gap))
      }
      const a = start('a')
      await clock.advance(gap)
      const runs = [a, start('b')]
      const last = 1 - first
      const early = await clock.runUntil(runs[first].promise)
      expect(early.outcome).toBe('completed')
      const releaseAt = Date.parse(early.finishedAt) + 30_000
      expect(engine.getStatus().sessions?.[first].warmUntil).toBe(new Date(releaseAt).toISOString())
      await clock.advance(releaseAt - clock.now() - 1)
      expect(world.deleted).toEqual([])
      await clock.advance(1)
      expect(world.deleted).toEqual([world.createRequests[first].name])
      const late = await clock.runUntil(runs[last].promise)
      expect(late.outcome).toBe('completed')
      expect(Date.parse(late.finishedAt) - Date.parse(early.finishedAt)).toBe(gap)
      const expiry = Date.parse(late.finishedAt) + 10 * 60_000
      expect(engine.getStatus().sessions?.[last].warmUntil).toBe(new Date(expiry).toISOString())
      await clock.advance(expiry - clock.now() - 1)
      expect(world.aliveRuntimes().map(runtime => runtime.name)).toEqual([world.createRequests[last].name])
      await clock.advance(1)
      expect(world.aliveRuntimes()).toHaveLength(0)
      expect(world.heldSocketCount()).toBe(0)
      await engine.dispose()
    })

  it('preserves both idle start times when the paid wait changes during handoff', async () => {
    const { clock, engine, world, runs, settings } = await twoRunning()
    const [a, b] = await clock.runUntil(Promise.all(runs.map(run => run.promise)))
    await clock.advance(5_000)
    engine.updateSettings({ ...settings, keepWarmMinutes: 2 })
    const deadlines = [Date.parse(a.finishedAt) + 30_000, Date.parse(b.finishedAt) + 120_000]
    expect(engine.getStatus().sessions?.map(slot => Date.parse(slot.warmUntil ?? ''))).toEqual(deadlines)
    await clock.advance(deadlines[0] - clock.now())
    expect(world.deleted).toEqual([world.createRequests[0].name])
    await clock.advance(deadlines[1] - clock.now())
    expect(world.aliveRuntimes()).toHaveLength(0)
    await engine.dispose()
  })

  it('reuses the retained GPU during handoff without extending the spare’s deadline', async () => {
    const { clock, engine, world, runs, start } = await twoRunning()
    const [a] = await clock.runUntil(Promise.all(runs.map(run => run.promise)))
    const next = start('next')
    await clock.advance(Date.parse(a.finishedAt) + 30_000 - clock.now())
    expect(world.deleted).toEqual([world.createRequests[0].name])
    expect(engine.getStatus().sessions?.[1].jobId).toBe('next')
    expect((await clock.runUntil(next.promise)).outcome).toBe('completed')
    expect(world.createdCount()).toBe(2)
    await engine.dispose()
  })

  it.each([0, 10])('handles both stops settling together with a %i minute wait', async keepWarmMinutes => {
    const { clock, engine, world, settings, runs } = await twoRunning()
    engine.updateSettings({ ...settings, keepWarmMinutes })
    await Promise.all([engine.cancelJob('a'), engine.cancelJob('b')])
    await Promise.all(runs.map(run => run.promise))
    await clock.advance(29_999)
    expect(world.deleted).toHaveLength(0)
    await clock.advance(1)
    expect(world.aliveRuntimes()).toHaveLength(keepWarmMinutes ? 1 : 0)
    await engine.dispose()
  })

  it('keeps the reattachment deadline separate from idle timers after restart', async () => {
    const { engine, settings, world, clock, tokenStore, stateStore, root, runs } = await twoRunning()
    engine.updateSettings({ ...settings, releaseOnQuit: false })
    await engine.dispose()
    await Promise.all(runs.map(run => run.promise))
    const next = createHarness({ pool: true, settings, world, clock, tokenStore, stateStore, root })
    expect(await next.engine.getResumableJobs()).toEqual(['a', 'b'])
    const reattachUntil = new Date(clock.now() + 5 * 60_000).toISOString()
    await next.engine.cancelJob('a')
    next.engine.updateSettings({ ...settings, keepWarmMinutes: 2 })
    await clock.advance(30_000)
    expect(world.deleted).toEqual([world.createRequests[0].name])
    expect(next.engine.getStatus().sessions?.[1]).toMatchObject({ jobId: 'b', warmUntil: reattachUntil })
    const restored = next.start('b', { resumePending: true, reattachOnly: true })
    expect((await clock.runUntil(restored.promise)).outcome).toBe('completed')
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    await next.engine.dispose()
  })
})

describe('paid runtime recovery barriers', () => {
  it('requires proof of kernel deletion before a busy GPU can be reused', async () => {
    const { world, clock, engine, runs, start } = await twoRunning()
    world.ignoreInterrupt = true
    world.ignoreKernelDelete = true
    const remove = world.api.deleteRuntime
    world.api.deleteRuntime = async () => undefined
    await clock.runUntil(engine.cancelJob('b'))
    expect(engine.canRunJob('c')).toBe(false)
    expect(engine.getStatus().cleanupPending).toBe(true)
    expect(world.aliveRuntimes().every(runtime => [...runtime.kernels.values()].some(kernel => kernel.busy))).toBe(true)
    await expect(start('c').promise).rejects.toThrow('No Colab runtime')
    world.api.deleteRuntime = remove
    await engine.dispose()
    await Promise.all(runs.map(run => run.promise))
  })

  it.each([0, 1])('quarantines an offline cancellation in slot %i until that exact GPU is gone', async index => {
    const { world, clock, engine, runs, stateStore, start } = await twoRunning()
    world.totalEpochs = 100
    const name = world.createRequests[index].name
    const busy = (): number => world.aliveRuntimes().flatMap(runtime => [...runtime.kernels.values()]).filter(kernel => kernel.busy).length
    world.offline = true
    await engine.cancelJob(index ? 'b' : 'a')
    expect((await runs[index].promise).outcome).toBe('canceled')
    world.offline = false
    expect(busy()).toBe(2)
    expect(engine.canRunJob('c')).toBe(false)
    expect(engine.getStatus().cleanupPending).toBe(true)
    expect(parsePool(stateStore.load())[index]).toMatchObject({ runtime: null, knownRuntimes: [name] })
    await expect(start('c').promise).rejects.toThrow('No Colab runtime')
    await clock.advance(61_000)
    expect(world.deleted).toEqual([name])
    expect(busy()).toBe(1)
    const third = start('c')
    await clock.advance(10_000)
    expect(busy()).toBe(2)
    expect(world.aliveRuntimes().every(runtime => runtime.kernels.size === 1)).toBe(true)
    await engine.dispose()
    await Promise.all([third.promise, runs[1 - index].promise])
  })

  it.each([0, 1])('keeps an adopted but unauthorized trainer in slot %i through reauthentication', async index => {
    const { world, clock, engine, runs, stateStore, tokenStore, settings, root } = await twoRunning()
    world.totalEpochs = 200
    engine.updateSettings({ ...settings, releaseOnQuit: false })
    await engine.dispose()
    await Promise.all(runs.map(run => run.promise))
    const next = createHarness({ pool: true, world, clock, stateStore, tokenStore, settings, root })
    expect(await next.engine.getResumableJobs()).toEqual(['a', 'b'])
    const ids = ['a', 'b']
    const target = world.createRequests[index].name
    const sibling = next.start(ids[1 - index], { resumePending: true })
    await clock.flush()
    const lookup = world.api.getRuntime
    let unauthorized = 4
    world.api.getRuntime = async name => {
      if (name === target && unauthorized-- > 0) throw new ColabApiError('Unauthorized', 401, null)
      return lookup(name)
    }
    const check = next.start(ids[index], { resumePending: true })
    expect(await check.promise).toMatchObject({ outcome: 'needs-approval', guidance: { code: 'reauth-required' } })
    expect(next.engine.getAuthState()).toMatchObject({ status: 'error', needsReauth: true })
    await clock.advance(370_000)
    expect(world.deleted).toEqual([])
    expect(parsePool(stateStore.load())[index].job).toMatchObject({ jobId: ids[index], awaitingReauth: true })
    expect(world.aliveRuntimes().every(runtime => runtime.trainer && !runtime.trainer.done)).toBe(true)
    expect(next.engine.getStatus().sessions?.[index].message).toContain('Manage sessions')
    world.api.getRuntime = lookup
    const interrupted = next.engine.signIn()
    await clock.flush()
    next.fakeAuth.failSignIn('Network unavailable')
    expect(await interrupted).toMatchObject({ status: 'error', needsReauth: true })
    const wrong = next.engine.signIn()
    await clock.flush()
    next.fakeAuth.completeSignIn('different@example.test')
    expect(await wrong).toMatchObject({ status: 'error', needsReauth: true })
    expect(tokenStore.tokens?.account?.email).toBe('first@example.test')
    expect(world.deleted).toEqual([])
    const signing = next.engine.signIn()
    await clock.flush()
    next.fakeAuth.completeSignIn('first@example.test')
    await signing
    await clock.flush()
    expect(await next.engine.getResumableJobs()).toEqual([ids[index]])
    const recovered = next.start(ids[index], { resumePending: true, reattachOnly: true })
    await clock.advance(10_000)
    expect(recovered.recorder.started).toEqual([{ resumed: true, gpu: 'L4' }])
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    expect(world.deleted).not.toContain(target)
    await next.engine.dispose()
    await Promise.all([recovered.promise, sibling.promise])
  })

  it.each([0, 1])('retains the original trainer through repeated inconclusive lookups in slot %i', async index => {
    const { world, clock, stateStore, tokenStore, engine, settings, runs, root } = await twoRunning()
    engine.updateSettings({ ...settings, releaseOnQuit: false })
    await engine.dispose()
    await Promise.all(runs.map(run => run.promise))
    const name = world.createRequests[index].name
    const lookup = world.api.getRuntime
    let attempts = 0
    world.api.getRuntime = async id => {
      if (id !== name) return lookup(id)
      if (++attempts % 2) throw new TypeError('fetch failed')
      return { ...await lookup(id), connectionInfo: null }
    }
    const next = createHarness({ pool: true, world, clock, stateStore, tokenStore, settings, root })
    expect(await next.engine.getResumableJobs()).toEqual([index ? 'a' : 'b'])
    const resumed = ['a', 'b'].map(id => next.start(id, { resumePending: true, uploadSignedInAt: settings.parallelSignedInAt }))
    await clock.advance(32_000)
    expect(attempts).toBeGreaterThan(4)
    expect(world.createdCount()).toBe(2)
    expect(parsePool(stateStore.load())[index].runtime?.name).toBe(name)
    expect(next.engine.getStatus().sessions?.[index].phase).toBe('reconnecting')
    world.api.getRuntime = lookup
    await clock.advance(90_000)
    for (const run of resumed) {
      expect((await run.promise).outcome).toBe('completed')
      expect(run.recorder.started).toEqual([{ resumed: true, gpu: 'L4' }])
    }
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    await next.engine.dispose()
  })

  it.each([0, 1])('rechecks the limit after replacement eligibility in slot %i', async index => {
    const { world, clock, engine, settings, runs } = await twoRunning()
    const list = world.api.listRuntimeSpecs
    let resume = (): void => undefined
    let checking = false
    world.api.listRuntimeSpecs = async () => {
      checking = true
      await new Promise<void>(resolve => { resume = resolve })
      return list()
    }
    world.reclaim(world.createRequests[index].name)
    await clock.advance(12_000)
    expect(checking).toBe(true)
    engine.updateSettings({ ...settings, maxSimultaneousJobs: 1 })
    world.api.listRuntimeSpecs = list
    resume()
    await clock.advance(12_000)
    expect(world.createRequests).toHaveLength(2)
    expect(world.aliveRuntimes()).toHaveLength(1)
    engine.updateSettings(settings)
    await clock.advance(150_000)
    expect(world.createdCount()).toBe(3)
    expect((await runs[index].promise).outcome).toBe('completed')
    expect((await runs[1 - index].promise).outcome).toBe('completed')
    await engine.dispose()
  })

  it.each([0, 1])('releases a replacement accepted before a limit reduction without starting its trainer in slot %i', async index => {
    const { world, clock, engine, settings, runs, stateStore } = await twoRunning()
    world.createDelayMs = 25_000
    world.reclaim(world.createRequests[index].name)
    await clock.advance(10_000)
    expect(world.createRequests[2]?.created).toBe(false)
    engine.updateSettings({ ...settings, maxSimultaneousJobs: 1 })
    await clock.advance(30_000)
    expect(world.deleted).toEqual([world.createRequests[2].name])
    expect(world.aliveRuntimes()).toHaveLength(1)
    expect(parsePool(stateStore.load())[0].createTimes).toHaveLength(3)
    engine.updateSettings(settings)
    await clock.advance(60_000)
    expect(world.createdCount()).toBe(3)
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    await engine.dispose()
    await Promise.all(runs.map(run => run.promise))
  })

  it('counts canceled allocations once across operation reconciliation, failed deletion and restart', async () => {
    const h = simulation()
    const { engine, clock, world, stateStore, tokenStore, settings } = h
    world.createDelayMs = 15_000
    for (const id of ['a', 'b', 'c']) {
      const run = h.start(id)
      await clock.advance(1_000)
      await engine.cancelJob(id)
      await run.promise
      await clock.advance(15_000)
      if (id !== 'c') await engine.releaseRuntime()
    }
    expect(world.createdCount()).toBe(3)
    const snapshot = new MemoryStateStore(stateStore.serialized)
    const remove = world.api.deleteRuntime
    world.api.deleteRuntime = async () => undefined
    await engine.dispose()
    const next = createHarness({ pool: true, clock, world, tokenStore, settings, stateStore: snapshot })
    await clock.advance(65_000)
    expect(parsePool(snapshot.load())[0].createTimes).toHaveLength(3)
    world.api.deleteRuntime = remove
    await next.engine.releaseRuntime()
    expect(parsePool(snapshot.load())[0].createTimes).toHaveLength(3)
    const run = next.start('fourth')
    await clock.advance(300_000)
    expect(world.createRequests).toHaveLength(3)
    await clock.advance(550_000)
    expect(world.createRequests[3].at - world.createRequests[0].at).toBeGreaterThanOrEqual(900_000)
    await next.engine.dispose()
    await run.promise
  })

  it.each([0, 1])('counts an unconfirmed release against capacity through quit and restart in slot %i', async index => {
    const { world, clock, engine, settings, stateStore, tokenStore, runs } = await twoRunning()
    const target = world.createRequests[index].name
    const remove = world.api.deleteRuntime
    world.api.deleteRuntime = async name => {
      if (name === target) throw new TypeError('fetch failed')
      await remove(name)
    }
    await engine.cancelJob(index ? 'b' : 'a')
    await clock.advance(40_000)
    expect(world.aliveRuntimes()).toHaveLength(2)
    expect(engine.getStatus().cleanupPending).toBe(true)
    expect(engine.getStatus().sessions?.[index].message).toContain('Manage sessions')
    expect(engine.canRunJob('c')).toBe(false)
    engine.updateSettings({ ...settings, releaseOnQuit: false })
    await clock.runUntil(engine.dispose())
    await Promise.all(runs.map(run => run.promise))
    // Even a successful DELETE response while GET still sees the GPU is inconclusive.
    world.api.deleteRuntime = async name => { if (name !== target) await remove(name) }
    const next = createHarness({ pool: true, world, clock, stateStore, tokenStore, settings })
    expect(await next.engine.getResumableJobs()).toEqual([index ? 'a' : 'b'])
    const active = next.start(index ? 'a' : 'b')
    await clock.advance(5_000)
    expect(next.engine.getStatus().cleanupPending).toBe(true)
    expect(next.engine.canRunJob('c')).toBe(false)
    expect(world.createdCount()).toBe(2)
    world.api.deleteRuntime = remove
    await next.engine.dispose()
    await active.promise
    expect(world.aliveRuntimes()).toHaveLength(0)
    expect(parsePool(stateStore.load()).every(slot => !slot.knownRuntimes.length)).toBe(true)
  })

  it('ignores old startup lookups after account change, even after reattachment grace and quit', async () => {
    const h = simulation()
    const { world, clock, engine, settings, stateStore, tokenStore } = h
    world.totalEpochs = 100
    const run = h.start('previous')
    await clock.advance(12_000)
    engine.updateSettings({ ...settings, releaseOnQuit: false })
    await engine.dispose()
    await run.promise
    const lookup = world.api.getRuntime
    let answer = (): void => undefined
    let waiting = false
    world.api.getRuntime = async name => {
      const runtime = await lookup(name)
      waiting = true
      await new Promise<void>(resolve => { answer = resolve })
      return runtime
    }
    const next = createHarness({ pool: true, world, clock, stateStore, tokenStore, settings })
    await clock.flush()
    expect(waiting).toBe(true)
    const signIn = next.engine.signIn()
    await clock.flush()
    next.fakeAuth.completeSignIn('other@example.test')
    await signIn
    answer()
    await clock.advance(370_000)
    expect(world.heldSocketCount()).toBe(0)
    expect(world.aliveRuntimes()[0].trainer?.done).toBe(false)
    expect(next.engine.getStatus().message).toContain('previous Google account')
    await next.engine.dispose()
    expect(world.deleted).toEqual([])
    expect(parsePool(stateStore.load())[0].job?.jobId).toBe('previous')
  })

  it.each([0, 1])('keeps late allocation cleanup visible in slot %i and only deletes on the original account', async index => {
    const h = simulation()
    const { clock, engine, world, fakeAuth } = h
    const first = index ? h.start('first') : null
    await clock.advance(10_000)
    world.createDelayMs = 35_000
    const second = h.start('second')
    await clock.advance(5_000)
    await engine.cancelJob('second')
    await second.promise
    if (first) {
      await engine.cancelJob('first')
      await first.promise
    }
    await engine.signOut()
    const signIn = async (email: string): Promise<void> => {
      const signing = engine.signIn()
      await clock.flush()
      fakeAuth.completeSignIn(email)
      await signing
      await clock.flush()
    }
    await signIn('other@example.test')
    await clock.advance(90_000)
    expect(engine.getStatus()).toMatchObject({ cleanupPending: true, phase: 'error', pendingAllocationJobId: 'second' })
    expect(engine.getStatus().message).toContain('Manage sessions')
    expect(engine.canRunJob('third')).toBe(false)
    expect(world.aliveRuntimes().map(r => r.name)).toEqual([world.createRequests[index].name])
    await engine.signOut()
    await signIn('first@example.test')
    expect(world.aliveRuntimes()).toHaveLength(0)
    expect(engine.getStatus().cleanupPending).toBeFalsy()
    await engine.dispose()
  })

  it.each([0, 1])('persists the second rate-limit attempt across restart before a canceled operation resolves in slot %i', async index => {
    const h = simulation()
    const { clock, world, engine, settings, tokenStore, stateStore } = h
    world.epochMs = 300_000
    const first = index ? h.start('a') : null
    await clock.advance(10_000)
    world.refuse({ message: 'Rate limit', status: 429 }, 1)
    const denied = h.start('b')
    await clock.flush()
    if (!first) await engine.cancelJob('b')
    expect((await denied.promise).outcome).toBe(first ? 'deferred' : 'canceled')
    await clock.advance(900_001)
    const operation = { name: 'operations/delayed', done: false, response: null, error: null }
    world.api.createRuntimeAndWait = async (_spec, options) => {
      options?.beforeSubmit?.()
      world.operations.set(operation.name, operation)
      options?.onOperation?.(operation)
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('Stopped'))))
    }
    const second = h.start('b')
    await clock.flush()
    await engine.cancelJob('b')
    await second.promise
    expect(parsePool(stateStore.load())[index].pendingCreate?.attempt).toBe(2)
    const snapshot = new MemoryStateStore(stateStore.serialized)
    engine.updateSettings({ ...settings, releaseOnQuit: false })
    await engine.dispose()
    await first?.promise
    world.operations.set(operation.name, { ...operation, done: true, error: { code: 429, message: 'Rate limit', details: [] } })
    const next = createHarness({ pool: true, world, clock, stateStore: snapshot, tokenStore, settings })
    await next.engine.getResumableJobs()
    expect(parsePool(snapshot.load())[0].refusal).toMatchObject({ kind: 'rate-limit', attempt: 2, retryAt: clock.now() + 1_800_000 })
    await next.engine.dispose()
  })
})

describe('account and runtime isolation', () => {
  it('checks for a sibling denial again when the training socket opens', async () => {
    const h = simulation()
    let open = (): void => undefined
    let connecting = false
    h.world.beforeTrainingOpen = async () => {
      connecting = true
      await new Promise<void>(resolve => { open = resolve })
    }
    const first = h.start('a')
    await h.clock.advance(10_000)
    expect(connecting).toBe(true)
    h.world.refuse({ message: 'Denied', status: 9, reason: 'DENYLISTED' }, 1)
    expect((await h.start('b').promise).guidance?.code).toBe('account-blocked')
    open()
    expect((await first.promise).guidance?.code).toBe('account-blocked')
    expect(h.world.cells.filter(cell => cell.kind === 'training')).toHaveLength(0)
    await h.engine.dispose()
  })

  it('blocks relaunch on kernel loss and retains denial when sign-in is canceled', async () => {
    const h = simulation()
    h.world.totalEpochs = 100
    const first = h.start('a')
    await h.clock.advance(10_000)
    h.world.refuse({ message: 'Denied', status: 9, reason: 'DENYLISTED' }, 1)
    expect((await h.start('b').promise).guidance?.code).toBe('account-blocked')
    h.world.killKernels()
    await h.clock.advance(75_000)
    expect((await first.promise).guidance?.code).toBe('account-blocked')
    const signing = h.engine.signIn()
    await h.clock.flush()
    h.engine.cancelSignIn()
    expect((await signing).status).toBe('signed-in')
    expect(parsePool(h.stateStore.load())[0].blockedAt).toBeTruthy()
    expect((await h.start('c').promise).guidance?.code).toBe('account-blocked')
    expect(h.world.cells.filter(cell => cell.kind === 'training')).toHaveLength(1)
    expect(h.world.createRequests).toHaveLength(2)
    await h.engine.dispose()
  })

  it.each(['refusal', 'pacing'])('restores account A’s %s after B and an app restart', async reason => {
    const h = simulation()
    const { world, clock, tokenStore, stateStore, settings } = h
    const start = clock.now()
    if (reason === 'refusal') {
      world.refuse({ message: 'Rate limit', status: 429 }, 1)
      const run = h.start('refused')
      await clock.advance(30_000)
      await h.engine.cancelJob('refused')
      await run.promise
    } else {
      world.totalEpochs = 1
      for (const id of ['one', 'two', 'three']) {
        await clock.runUntil(h.start(id).promise)
        await h.engine.releaseRuntime()
      }
    }
    await h.engine.signOut()
    const other = h.engine.signIn()
    await clock.flush()
    h.fakeAuth.completeSignIn('other@example.test')
    await other
    expect(parsePool(stateStore.load())[0]).toMatchObject({ createTimes: [], refusal: null })
    await h.engine.signOut()
    await h.engine.dispose()
    expect(stateStore.load()).not.toContain('@example.test')
    const next = createHarness({ pool: true, world, clock, tokenStore, stateStore, settings })
    const back = next.engine.signIn()
    await clock.flush()
    next.fakeAuth.completeSignIn('FIRST@example.test')
    await back
    const count = world.createRequests.length
    const job = next.start('back')
    await clock.advance(start + 899_999 - clock.now())
    expect(world.createRequests).toHaveLength(count)
    await clock.advance(1)
    expect(world.createRequests).toHaveLength(count + 1)
    await next.engine.dispose()
    await job.promise
  })

  it('honors an account block on both slots, including a previously healthy idle GPU', async () => {
    const h = simulation()
    const first = h.start('first')
    await h.clock.advance(10_000)
    h.world.refuse({ message: 'Blocked', status: 9, reason: 'DENYLISTED' }, 1)
    expect((await h.start('second').promise).guidance?.code).toBe('account-blocked')
    expect((await h.clock.runUntil(first.promise)).outcome).toBe('completed')
    expect((await h.start('third').promise).guidance?.code).toBe('account-blocked')
    expect(h.world.createRequests).toHaveLength(2)
    expect(h.world.cells.filter(cell => cell.kind === 'training')).toHaveLength(1)
    await h.clock.advance(31_000)
    expect(h.world.aliveRuntimes()).toHaveLength(0)
    await h.engine.dispose()
  })

  it('does not allocate a second GPU from a cached paid plan when verification is unavailable', async () => {
    const h = simulation()
    await h.engine.dispose()
    const getTier = h.world.api.getSubscriptionTier
    h.world.api.getSubscriptionTier = async () => { throw new TypeError('fetch failed') }
    const next = createHarness({ pool: true, clock: h.clock, world: h.world, settings: h.settings, tokenStore: h.tokenStore })
    const first = next.start('one')
    await h.clock.advance(15_000)
    expect(next.engine.getAuthState()).toMatchObject({ account: { tier: 'unknown' } })
    expect(next.engine.canRunJob('two')).toBe(false)
    h.world.api.getSubscriptionTier = getTier
    await next.engine.listGpuOptions()
    expect(next.engine.getAuthState()).toMatchObject({ account: { tier: 'pro' } })
    expect(next.engine.canRunJob('two')).toBe(true)
    expect(h.world.createdCount()).toBe(1)
    await next.engine.dispose()
    await first.promise
  })

  it.each(['free', 'unknown'] as const)('keeps %s accounts on one GPU even with an old paid setting', async tier => {
    const h = simulation()
    h.world.tier = tier === 'free' ? 'SUBSCRIPTION_TIER_FREE' : 'UNKNOWN'
    await h.clock.advance(1000)
    const first = h.start('first')
    await h.clock.advance(10_000)
    expect(h.engine.canRunJob('second')).toBe(false)
    expect(h.world.createdCount()).toBe(1)
    await h.engine.dispose()
    await first.promise
  })

  it('does not inherit approval after a new sign-in, or create a second GPU for a lone job', async () => {
    const h = simulation()
    const first = h.start('first')
    await h.clock.advance(30_000)
    expect(h.world.createdCount()).toBe(1)
    await expect(h.engine.signOut()).rejects.toThrow('Finish or stop')
    await expect(h.engine.signIn()).rejects.toThrow('Finish or stop')
    await h.clock.runUntil(first.promise)
    await h.engine.signOut()
    const signingIn = h.engine.signIn()
    await h.clock.flush()
    h.fakeAuth.completeSignIn('second@example.test')
    const auth = await signingIn
    expect(auth.status).toBe('signed-in')
    expect(effectiveColabLimit(h.settings, auth)).toBe(1)
    const second = h.start('second')
    await h.clock.advance(10_000)
    expect(h.engine.canRunJob('third')).toBe(false)
    await h.engine.dispose()
    await second.promise
  })

  it('keeps checkpoint restarts, snapshot responses, logs and metrics on their own runtime', async () => {
    const h = simulation()
    h.world.totalEpochs = 25
    const first = h.start('first')
    await h.clock.advance(10_000)
    const second = h.start('second')
    await h.clock.advance(45_000)
    const id = '11111111-2222-3333-4444-555555555555'
    const controls = join(second.request.workspaceDir, 'training-controls')
    writeFileSync(join(controls, 'request.json'), JSON.stringify({ id, action: 'export', expiresAt: h.clock.now() / 1000 + 180 }))
    await h.clock.advance(15_000)
    expect(existsSync(join(controls, id, 'model.nam'))).toBe(true)
    expect(existsSync(join(first.request.workspaceDir, 'training-controls', id))).toBe(false)
    h.world.reclaim(h.world.createRequests[1].name)
    await h.clock.advance(200_000)
    expect((await first.promise).restartCount).toBe(0)
    expect((await second.promise).restartCount).toBe(1)
    expect(second.recorder.restarts[0].resumedFromCheckpoint).toBe(true)
    expect(first.recorder.terminal).not.toContain('Restoring states')
    expect(second.recorder.terminal).toContain('Restoring states')
    for (const { request } of [first, second]) {
      expect(readFileSync(join(request.workspaceDir, 'esr-history.jsonl'), 'utf8').trim().split('\n')).toHaveLength(25)
    }
    await h.engine.dispose()
  })

  it('rejects a stale release for a busy runtime and only releases the named idle GPU', async () => {
    const h = simulation()
    const first = h.start('first')
    await h.clock.advance(20_000)
    const second = h.start('second')
    await h.clock.advance(15_000)
    const [a, b] = h.world.createRequests
    await expect(h.engine.releaseRuntime(a.name)).rejects.toThrow('Stop this Colab job')
    await h.engine.releaseRuntime('runtimes/user')
    expect(h.world.deleted).toHaveLength(0)
    await h.engine.cancelJob('second')
    await second.promise
    await h.engine.releaseRuntime(b.name)
    expect(h.world.deleted).toEqual([b.name])
    expect((await h.clock.runUntil(first.promise)).outcome).toBe('completed')
    await h.engine.dispose()
  })

  it('does not replace a reclaimed second GPU until a lowered limit permits it', async () => {
    const h = simulation()
    const first = h.start('first')
    await h.clock.advance(10_000)
    const second = h.start('second')
    await h.clock.advance(20_000)
    h.engine.updateSettings({ ...h.settings, maxSimultaneousJobs: 1 })
    h.world.reclaim(h.world.createRequests[1].name)
    await h.clock.advance(40_000)
    expect(h.world.createdCount()).toBe(2)
    expect(h.world.aliveRuntimes()).toHaveLength(1)
    await h.clock.advance(160_000)
    expect((await first.promise).outcome).toBe('completed')
    expect((await second.promise).outcome).toBe('completed')
    expect(h.world.createdCount()).toBe(3)
    expect(h.world.deleted[0]).toBe(h.world.createRequests[0].name)
    await h.engine.dispose()
  })

  it('migrates single-runtime state and ignores sibling and foreign entries during orphan cleanup', async () => {
    const h = simulation()
    const { clock, world, stateStore, tokenStore, settings } = h
    const first = h.start('first')
    await clock.advance(20_000)
    expect(JSON.parse(stateStore.load() ?? '{}').version).toBe(1)
    const second = h.start('second')
    await clock.advance(20_000)
    h.engine.updateSettings({ ...settings, releaseOnQuit: false })
    await h.engine.dispose()
    await Promise.all([first.promise, second.promise])
    const slots = parsePool(stateStore.load())
    world.addForeignRuntime('runtimes/user')
    slots[0].knownRuntimes.push(world.createRequests[1].name, 'runtimes/user')
    slots[1].knownRuntimes.push(world.createRequests[0].name)
    stateStore.save(JSON.stringify({ version: 2, slots }))
    const next = createHarness({ pool: true, clock, world, stateStore, tokenStore, settings })
    expect(await next.engine.getResumableJobs()).toEqual(['first', 'second'])
    expect(world.deleted).toHaveLength(0)
    await next.engine.dispose()
    expect(world.aliveRuntimes().map(r => r.name)).toEqual(['runtimes/user'])
  })
})
