import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockPaths = vi.hoisted(() => ({
  userDataPath: `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/nam-bot-queue-colab-${Date.now()}-${Math.random().toString(16).slice(2)}`
}))

vi.mock('electron', () => ({
  app: { getPath: () => mockPaths.userDataPath, getVersion: () => '0.7.1' },
  shell: { openPath: vi.fn() }
}))

const runNamFullMock = vi.hoisted(() => vi.fn<typeof import('../backend/adapter').runNamFull>())
const inspectTorchRuntimeMock = vi.hoisted(() => vi.fn())
const analyzeNamLatencyMock = vi.hoisted(() => vi.fn())
const detectNamVersionMock = vi.hoisted(() => vi.fn<typeof import('../backend/adapter').detectNamVersion>())
const requestTrainingControlMock = vi.hoisted(() => vi.fn<typeof import('./training-control').requestTrainingControl>())
const writeTrainingReportMock = vi.hoisted(() => vi.fn<typeof import('../reports/training-report').writeTrainingReport>())

vi.mock('./training-control', () => ({ requestTrainingControl: requestTrainingControlMock }))
vi.mock('../reports/training-report', () => ({ writeTrainingReport: writeTrainingReportMock }))
vi.mock('../backend/adapter', () => ({
  analyzeNamLatency: analyzeNamLatencyMock,
  compareVersions: (left: string, right: string): number => left.localeCompare(right, undefined, { numeric: true }),
  detectNamVersion: detectNamVersionMock,
  inspectTorchRuntime: inspectTorchRuntimeMock,
  runNamFull: runNamFullMock
}))

import { COLAB_FEATURES } from '../../shared/colab-features'
import { FakeClock, FakeColab } from '../colab/testing/fake-colab'
import { ColabApiError } from '../colab/colab-api'
import { createHarness, MemoryTokenStore, removeTestFolders, signedInTokens } from '../colab/testing/harness'
import { parsePool } from '../colab/session-state'
import { getColabSettings, resetColabRegistry, setColabService, setColabSettings } from '../persistence/colab-service-registry'
import { defaultSettings } from '../types'
import {
  DEFAULT_COLAB_SETTINGS,
  effectiveColabLimit,
  type ColabAuthState,
  type ColabGpuOption,
  type ColabJobHandlers,
  type ColabJobRequest,
  type ColabJobResult,
  type ColabSessionStatus,
  type ColabSettings,
  type ColabTrainingService
} from '../types/colab'
import { DEFAULT_PRESET_ID, defaultJobSpec, normalizeJobSpec, type JobRuntimeState, type JobSpec } from '../types/jobs'
import { QueueManager } from './queueManager'

interface FakeRun {
  request: ColabJobRequest
  handlers: ColabJobHandlers
  settle: (result: ColabJobResult) => void
  settled: boolean
}

function colabResult(outcome: ColabJobResult['outcome'], overrides: Partial<ColabJobResult> = {}): ColabJobResult {
  return {
    outcome,
    exitCode: outcome === 'completed' ? 0 : null,
    message: outcome === 'completed' ? 'Training finished on Colab.' : `Outcome: ${outcome}`,
    guidance: null,
    downloadedFiles: [],
    epochsCompleted: 0,
    lastEsr: null,
    gpu: 'T4',
    reconnectCount: 0,
    restartCount: 0,
    queueWaitMs: 0,
    startedAt: '2026-12-10T10:00:00.000Z',
    finishedAt: '2026-12-10T10:30:00.000Z',
    ...overrides
  }
}

const idleStatus: ColabSessionStatus = {
  phase: 'idle', jobId: null, runtime: null, message: '', guidance: null, nextRetryAt: null,
  attempt: 0, reconnectCount: 0, warmUntil: null, updatedAt: '2026-12-10T10:00:00.000Z'
}

/** Stands in for the Colab core: one job at a time, driven by the test. */
class FakeColabService implements ColabTrainingService {
  auth: ColabAuthState = { status: 'signed-in', account: { email: null, tier: 'free', signedInAt: '2026-12-10T09:00:00.000Z' } }
  status: ColabSessionStatus = { ...idleStatus }
  runs: FakeRun[] = []
  cancelCalls: string[] = []
  /** cancelJob resolves the pending run as 'canceled', as the real service promises. */
  answersCancel = true
  /** Called for every job handed over; lets a test play the Colab side. */
  onRun: (run: FakeRun) => void = () => undefined
  maxConcurrentRuns = 0
  private readonly statusListeners = new Set<(status: ColabSessionStatus) => void>()

  get activeRun(): FakeRun | null {
    return this.runs.find((run) => !run.settled) ?? null
  }

  getAuthState(): ColabAuthState { return this.auth }
  async signIn(): Promise<ColabAuthState> { return this.auth }
  cancelSignIn(): void {}
  async signOut(): Promise<void> {}
  getStatus(): ColabSessionStatus { return this.status }
  async listGpuOptions(): Promise<ColabGpuOption[]> { return [] }
  async releaseRuntime(): Promise<void> {}
  updateSettings(_settings: ColabSettings): void {}
  /** Interrupted runs this service still has alive on Colab; a test may replace the whole answer. */
  getResumableJobs: () => Promise<string[]> = async () => []
  private readonly authListeners = new Set<(state: ColabAuthState) => void>()

  onAuthState(listener: (state: ColabAuthState) => void): () => void {
    this.authListeners.add(listener)
    return () => { this.authListeners.delete(listener) }
  }

  emitAuth(state: ColabAuthState): void {
    this.auth = state
    for (const listener of [...this.authListeners]) listener(state)
  }
  async dispose(): Promise<void> {}

  onStatus(listener: (status: ColabSessionStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => { this.statusListeners.delete(listener) }
  }

  emitStatus(status: Partial<ColabSessionStatus>): void {
    this.status = { ...this.status, ...status, updatedAt: new Date().toISOString() }
    for (const listener of [...this.statusListeners]) listener(this.status)
  }

  runJob(request: ColabJobRequest, handlers: ColabJobHandlers): Promise<ColabJobResult> {
    if (this.activeRun) return Promise.reject(new Error('A Colab job is already running'))
    return new Promise<ColabJobResult>((resolve) => {
      const run: FakeRun = {
        request,
        handlers,
        settled: false,
        settle: (result) => {
          if (run.settled) return
          run.settled = true
          resolve(result)
        }
      }
      this.runs.push(run)
      this.maxConcurrentRuns = Math.max(this.maxConcurrentRuns, this.runs.filter((entry) => !entry.settled).length)
      this.onRun(run)
    })
  }

  async cancelJob(jobId: string): Promise<void> {
    this.cancelCalls.push(jobId)
    const run = this.activeRun
    if (this.answersCancel && run?.request.jobId === jobId) run.settle(colabResult('canceled', { message: 'Canceled.' }))
  }
}

function writeNamModel(filePath: string, weights: number[] = []): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ version: '0.0.0', architecture: 'WaveNet', config: {}, weights, metadata: {} }), 'utf-8')
}

/** What the real service does once Colab hands over a GPU: report, stream, mirror the results, finish. */
function trainOnColab(service: FakeColabService, run: FakeRun, options: { resumed?: boolean; exitCode?: number } = {}): void {
  const { request, handlers } = run
  service.emitStatus({ phase: 'starting-runtime', jobId: request.jobId, message: 'Starting the Colab runtime', nextRetryAt: null })
  handlers.onLog('Colab assigned a T4 GPU.')
  handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: options.resumed === true })
  service.emitStatus({ phase: 'training', jobId: request.jobId, message: 'Training on Colab', runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() } })
  handlers.onTerminalData('Epoch 0/1 ━━━━ 12/12 0:00:07 • 0:00:00 9.0it/s\n')
  mkdirSync(request.workspaceDir, { recursive: true })
  writeFileSync(join(request.workspaceDir, 'esr-history.jsonl'),
    `${JSON.stringify({ epoch: 1, step: 12, models: [{ submodelIndex: 0, submodelName: 'channels_3', esr: 0.02 }] })}\n`)
  // The trainer names its folder by the Colab runtime's clock (UTC), whatever the local time is.
  if ((options.exitCode ?? 0) === 0) writeNamModel(join(request.outputRootDir, '2020-01-01-00-00-00', 'model.nam'))
  handlers.onEpochProgress?.(1, 0.02)
  run.settle(colabResult('completed', { exitCode: options.exitCode ?? 0, epochsCompleted: 1, lastEsr: 0.02 }))
}

function buildJobSpec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    ...defaultJobSpec,
    id: 'colab-job',
    name: 'Colab Capture',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    presetId: DEFAULT_PRESET_ID,
    trainingTarget: 'colab',
    inputAudioPath: join(mockPaths.userDataPath, 'input.wav'),
    outputAudioPath: join(mockPaths.userDataPath, 'output.wav'),
    outputRootDir: join(mockPaths.userDataPath, 'models'),
    ...overrides,
    trainingOverrides: { ...defaultJobSpec.trainingOverrides, latencyMode: 'manual', ...(overrides.trainingOverrides ?? {}) }
  }
}

function createQueueManager(): QueueManager {
  const queueManager = new QueueManager()
  queueManager.setSettings(defaultSettings)
  return queueManager
}

/** A local trainer that writes a model and exits cleanly. */
function trainLocally(): void {
  runNamFullMock.mockImplementation(async (_settings, args, hooks) => {
    writeNamModel(join(args.outputRootDir, 'model.nam'))
    hooks.onStarted(4321)
    hooks.onExit(0)
    return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
  })
}

const queuePath = (): string => join(mockPaths.userDataPath, 'queue.json')
const savedQueue = (): JobRuntimeState[] => JSON.parse(readFileSync(queuePath(), 'utf-8')) as JobRuntimeState[]

const consent = '2026-12-10T09:00:00.000Z'
let service: FakeColabService

beforeEach(() => {
  rmSync(mockPaths.userDataPath, { recursive: true, force: true })
  mkdirSync(mockPaths.userDataPath, { recursive: true })
  for (const mock of [runNamFullMock, inspectTorchRuntimeMock, analyzeNamLatencyMock, writeTrainingReportMock, requestTrainingControlMock, detectNamVersionMock]) mock.mockReset()
  writeTrainingReportMock.mockImplementation(async (_data, _format, destination) => {
    writeFileSync(destination, 'report')
    return destination
  })
  inspectTorchRuntimeMock.mockResolvedValue(null)
  detectNamVersionMock.mockResolvedValue(null)
  service = new FakeColabService()
  setColabService(service)
  setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: true })
})

afterEach(() => {
  resetColabRegistry()
  removeTestFolders()
  rmSync(mockPaths.userDataPath, { recursive: true, force: true })
})

describe('training target routing', () => {
  it('drops discarded ESR points and reads replacement epochs after a checkpoint restart', async () => {
    const manager = createQueueManager()
    const job = buildJobSpec()
    const record = (epoch: number, esr: number): string =>
      `${JSON.stringify({ epoch, step: epoch * 12, models: [{ submodelIndex: 0, submodelName: 'channels_3', esr }] })}\n`
    const first = record(1, 0.03)
    service.onRun = ({ request, handlers }): void => {
      writeFileSync(join(request.workspaceDir, 'esr-history.jsonl'), first + record(2, 0.02) + record(3, 0.01))
      handlers.onStarted({ runtime: { id: 'one', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
      handlers.onEpochProgress?.(3, 0.01)
    }
    manager.addToQueue(job, undefined, consent)
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(manager.getCurrentJob(job.id)?.esrHistory).toHaveLength(3))
    const { request, handlers, settle } = service.runs[0]
    handlers.onRestarted?.({
      reason: 'runtime-reclaimed', resumedFromCheckpoint: true, resumedFromEpoch: 1, restartCount: 1, message: 'Resuming.'
    })
    expect(manager.getCurrentJob(job.id)).toMatchObject({ currentEpoch: 1, esrHistory: [{ epoch: 1 }] })
    writeFileSync(join(request.workspaceDir, 'esr-history.jsonl'), first + record(2, 0.04))
    handlers.onStarted({ runtime: { id: 'two', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
    expect(manager.getCurrentJob(job.id)?.esrHistory).toMatchObject([{ epoch: 1 }, { epoch: 2, models: [{ esr: 0.04 }] }])
    settle(colabResult('canceled'))
    await processing
  })

  it('trains a Colab job through the Colab service with the same records as a local job', async () => {
    const manager = createQueueManager()
    const job = buildJobSpec({ appendPresetToModelFileName: true, saveTrainingHtml: true })
    const statuses: string[] = []
    manager.on('jobUpdated', (runtime: JobRuntimeState) => statuses.push(runtime.status))
    service.onRun = (run) => trainOnColab(service, run)
    manager.addToQueue(job, undefined, consent)

    await manager.startQueue()

    expect(runNamFullMock).not.toHaveBeenCalled()
    expect(detectNamVersionMock).not.toHaveBeenCalled()
    const { request } = service.runs[0]
    expect(request).toMatchObject({ jobId: job.id, noPlots: true, analyzeLatencyRemotely: false })
    expect(request.job.inputAudioPath).toBe(job.inputAudioPath)
    expect(dirname(request.outputRootDir)).toBe(job.outputRootDir)
    expect(basename(request.outputRootDir)).toMatch(/^\d{4}(-\d{2}){5}-colab$/)

    const [runtime] = manager.getQueue()
    expect(runtime.status).toBe('succeeded')
    expect(statuses).toEqual(expect.arrayContaining(['queued', 'preparing', 'running', 'finalizing', 'succeeded']))
    expect(runtime).toMatchObject({ trainingTarget: 'colab', pid: null, exitCode: 0, currentEpoch: 1, colab: { gpu: 'T4', waitingForGpu: false } })
    expect(runtime.deviceSummary).toMatchObject({ acceleratorRequested: 'gpu', deviceName: 'T4 (Google Colab)' })
    expect(runtime.esrHistory).toEqual([{ epoch: 1, step: 12, models: [{ submodelIndex: 0, submodelName: 'channels_3', esr: 0.02 }] }])
    expect(runtime.resolvedRunDirectory).toBe(join(request.outputRootDir, '2020-01-01-00-00-00'))
    expect(runtime.publishedModelPath).toBe(join(request.outputRootDir, '2020-01-01-00-00-00', 'Colab Capture - A2 Standard.nam'))
    expect(JSON.parse(readFileSync(runtime.publishedModelPath ?? '', 'utf-8'))).toMatchObject({ metadata: { nam_bot: { preset_name: 'A2 Standard' } } })
    expect(runtime.trainingReports).toHaveLength(1)
    const terminalLog = readFileSync(runtime.terminalLogPath ?? '', 'utf-8')
    expect(terminalLog).toContain('Epoch 0/1')
    expect(terminalLog).toContain('[NAM-BOT] Training started on a Colab T4 GPU.')
    expect(runtime.userMessages).toContain('Colab assigned a T4 GPU.')
    expect(existsSync(runtime.generatedConfigPaths?.dataConfig ?? '')).toBe(true)
    expect(savedQueue()[0]).toMatchObject({ status: 'succeeded', trainingTarget: 'colab' })
  })

  it('trains jobs without a training target locally, including jobs and runs saved before Colab existed', async () => {
    const legacyJob: Record<string, unknown> = { ...buildJobSpec({ id: 'legacy' }) }
    delete legacyJob.trainingTarget
    setColabSettings(DEFAULT_COLAB_SETTINGS)
    expect(normalizeJobSpec(legacyJob).trainingTarget).toBeUndefined()
    expect(normalizeJobSpec({ ...legacyJob, trainingTarget: 'somewhere-else' }).trainingTarget).toBeUndefined()
    expect(normalizeJobSpec({ ...legacyJob, trainingTarget: 'colab' }).trainingTarget).toBeUndefined()
    writeFileSync(queuePath(), JSON.stringify([{ jobId: 'legacy', jobName: 'Legacy', status: 'queued', pid: null, frozenJob: legacyJob, userMessages: [] }]))
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()

    await manager.resumeQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('succeeded'))

    expect(runNamFullMock).toHaveBeenCalledTimes(1)
    expect(service.runs).toHaveLength(0)
    expect(manager.getQueue()[0].colab).toBeUndefined()
  })

  it('lets the Colab runtime analyze latency, so no local NAM install is needed', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => {
      run.handlers.onLatencyAnalysis?.({ ok: true, recommendedLatency: 41.6, inputVersion: '3.0.0', strongInputMatch: true, warnings: null, delays: [42], errorMessage: null, output: '' })
      trainOnColab(service, run)
    }
    manager.addToQueue(buildJobSpec({ trainingOverrides: { latencyMode: 'auto', latencySamples: 0 } }), undefined, consent)

    await manager.startQueue()

    expect(service.runs[0].request.analyzeLatencyRemotely).toBe(true)
    expect(analyzeNamLatencyMock).not.toHaveBeenCalled()
    const [runtime] = manager.getQueue()
    expect(runtime.status).toBe('succeeded')
    expect(runtime.latencyAlignment).toMatchObject({ mode: 'auto', status: 'auto_applied', delaySamples: 42, inputVersion: '3.0.0' })
    expect(JSON.parse(readFileSync(runtime.generatedConfigPaths?.dataConfig ?? '', 'utf-8'))).toMatchObject({ common: { delay: 42 } })
    expect(JSON.parse(readFileSync(runtime.publishedModelPath ?? '', 'utf-8'))).toMatchObject({ metadata: { nam_bot: { auto_latency_samples: 42 } } })
  })

  it('only accepts a Colab job into the queue when NAM-BOT can start it by itself', async () => {
    const manager = createQueueManager()
    await expect(manager.validateJobCanTrain(buildJobSpec(), consent)).resolves.toBeUndefined()
    service.auth = { status: 'signed-out' }
    await expect(manager.validateJobCanTrain(buildJobSpec())).rejects.toThrow('Sign in to Google')
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: false })
    await expect(manager.validateJobCanTrain(buildJobSpec())).rejects.toThrow('turned off')
    setColabService(null)
    await expect(manager.validateJobCanTrain(buildJobSpec())).rejects.toThrow('not available')
    // The local A2 version gate still applies to local jobs only.
    setColabSettings(DEFAULT_COLAB_SETTINGS)
    manager.setKnownNamVersion(defaultSettings, '0.12.0')
    await expect(manager.validateJobCanTrain(buildJobSpec({ trainingTarget: 'local' }))).rejects.toThrow('0.13.0')
  })
})

describe('live queue location', () => {
  const changes = [
    ['local', 'both'], ['local', 'colab'], ['colab', 'local'],
    ['colab', 'both'], ['both', 'local'], ['both', 'colab']
  ] as const

  it.each(changes)('keeps restart pause through %s → %s and uses only the new lanes on resume', async (previous, location) => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, trainingLocation: previous })
    createQueueManager().addManyToQueue([buildJobSpec({ id: 'a' }), buildJobSpec({ id: 'b' })], consent)
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    service.onRun = run => trainOnColab(service, run)
    manager.changeTrainingLocation({ previous, location, signedInAt: consent, approvedJobIds: ['a', 'b'] })
    expect(manager.getControlState().pauseReason).toBe('restart')
    expect(savedQueue().map(job => job.trainingTarget)).toEqual([location, location])
    expect(service.runs).toHaveLength(0)
    expect(runNamFullMock).not.toHaveBeenCalled()
    await manager.resumeQueue()
    await vi.waitFor(() => expect(manager.getQueue().every(job => job.status === 'succeeded')).toBe(true), { timeout: 3000 })
    expect(service.runs.length + runNamFullMock.mock.calls.length).toBe(2)
    expect(service.runs).toHaveLength(location === 'both' ? 1 : location === 'local' ? 0 : 2)
  })

  it.each(changes)('fills added lanes and drains removed lanes once: %s → %s', async (previous, location) => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, trainingLocation: previous })
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    const exits: Array<() => void> = []
    runNamFullMock.mockImplementation(async (_settings, args, hooks) => {
      writeNamModel(join(args.outputRootDir, 'model.nam'))
      hooks.onStarted(123)
      exits.push(() => hooks.onExit(0))
      return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
    })
    service.onRun = run => run.handlers.onStarted({ runtime: { id: 'gpu', gpu: 'L4', startedAt: consent }, resumed: false })
    const ids = ['a', 'b', 'c']
    manager.addManyToQueue(ids.map(id => buildJobSpec({ id, name: id })), consent)
    const processing = manager.startQueue()
    const running = (): JobRuntimeState[] => manager.getQueue().filter(job => job.status === 'running')
    await vi.waitFor(() => expect(running()).toHaveLength(previous === 'both' ? 2 : 1))
    const pinned = running().map(job => [job.jobId, job.trainingTarget, job.startedAt])
    manager.changeTrainingLocation({ previous, location, signedInAt: consent, approvedJobIds: ids })
    await vi.waitFor(() => expect(running()).toHaveLength(2))
    expect(running().slice(0, pinned.length).map(job => [job.jobId, job.trainingTarget, job.startedAt])).toEqual(pinned)
    expect(service.runs[0].request.cancelSignal?.aborted).toBe(false)
    expect(service.cancelCalls).toEqual([])
    trainLocally()
    service.onRun = run => trainOnColab(service, run)
    if (service.activeRun) trainOnColab(service, service.activeRun)
    exits[0]()
    await processing
    await vi.waitFor(() => expect(manager.getQueue().every(job => job.status === 'succeeded')).toBe(true), { timeout: 3000 })
    expect(service.runs.length + runNamFullMock.mock.calls.length).toBe(ids.length)
    expect(service.maxConcurrentRuns).toBe(1)
    expect(manager.getQueue()[2].trainingTarget).toBe(location === 'both' ? 'colab' : location)
  })

  it('rejects missing approval, a changed queue and a different sign-in before saving or dispatching', () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    const manager = createQueueManager()
    manager.addManyToQueue([buildJobSpec({ id: 'a' }), buildJobSpec({ id: 'b' })])
    const before = savedQueue()
    const change = { previous: 'local', location: 'both', signedInAt: consent, approvedJobIds: ['a'] } as const
    for (const approvedJobIds of [[], ['a']]) {
      expect(() => manager.changeTrainingLocation({ ...change, approvedJobIds })).toThrow('queue changed')
    }
    expect(() => manager.changeTrainingLocation({ ...change, signedInAt: 'other', approvedJobIds: ['a', 'b'] })).toThrow('Confirm')
    expect(savedQueue()).toEqual(before)
    expect(getColabSettings().trainingLocation).toBe('local')
    expect(service.runs).toHaveLength(0)
  })

  it('redirects a slow local version check exactly once without launching NAM', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    const manager = createQueueManager()
    let finish = (): void => undefined
    detectNamVersionMock.mockImplementation(() => new Promise(resolve => { finish = () => resolve('0.13.0') }))
    service.onRun = run => trainOnColab(service, run)
    manager.addToQueue(buildJobSpec({ id: 'a' }))
    const processing = manager.startQueue()
    manager.changeTrainingLocation({ previous: 'local', location: 'colab', approvedJobIds: ['a'], signedInAt: consent })
    expect(service.runs).toHaveLength(0)
    finish()
    await processing
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('succeeded'))
    expect(service.runs).toHaveLength(1)
    expect(runNamFullMock).not.toHaveBeenCalled()
  })

  it('waits for the local analyzer to release its workspace before rerouting to Colab', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    let finish = (): void => undefined
    analyzeNamLatencyMock.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ ok: false }) }))
    service.onRun = run => trainOnColab(service, run)
    manager.addToQueue(buildJobSpec({ id: 'slow', trainingOverrides: { latencyMode: 'auto', latencySamples: 0 } }))
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(analyzeNamLatencyMock).toHaveBeenCalledOnce())
    const workspace = manager.getQueue()[0].workspaceDirectory
    manager.changeTrainingLocation({ previous: 'local', location: 'colab', signedInAt: consent, approvedJobIds: ['slow'] })
    expect(service.runs).toHaveLength(0)
    finish()
    await processing
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('succeeded'))
    expect(existsSync(workspace ?? '')).toBe(false)
    expect(service.runs).toHaveLength(1)
    expect(runNamFullMock).not.toHaveBeenCalled()
  })

  it('requires new consent when retrying historical local work under Both', () => {
    const manager = createQueueManager()
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    const job = manager.addToQueue(buildJobSpec({ id: 'old' }))
    job.status = 'failed'
    manager.changeTrainingLocation({ previous: 'local', location: 'both', signedInAt: consent, approvedJobIds: [] })
    expect(() => manager.retryJob('old')).toThrow('Confirm')
    expect(manager.retryJob('old', consent)).toMatchObject({ trainingTarget: 'both', uploadSignedInAt: consent })
    expect(manager.getQueue()[0].trainingTarget).toBe('local')
  })

  it('waits for confirmed cleanup on a removed Colab lane and ignores stale assignment events', async () => {
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    manager.addToQueue(buildJobSpec(), undefined, consent)
    const processing = manager.startQueue()
    const [run] = service.runs
    manager.changeTrainingLocation({ previous: 'colab', location: 'local', approvedJobIds: [] })
    expect(run.request.cancelSignal?.aborted).toBe(true)
    run.handlers.onStarted({ runtime: { id: 'late', gpu: 'L4', startedAt: consent }, resumed: false })
    service.emitStatus({ cleanupPending: true, phase: 'error' })
    run.settle(colabResult('canceled'))
    await processing
    expect(savedQueue()[0]).toMatchObject({ status: 'queued', awaitingColabRelease: true })
    expect(runNamFullMock).not.toHaveBeenCalled()
    service.emitStatus({ cleanupPending: false, phase: 'idle' })
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('succeeded'))
    expect(runNamFullMock).toHaveBeenCalledTimes(1)
    expect(service.runs).toHaveLength(1)
  })
})

describe('experimental parallel Colab queue with simulated kernels', () => {
  beforeEach(() => { COLAB_FEATURES.parallelJobs = true })
  afterEach(() => { COLAB_FEATURES.parallelJobs = false })

  function simulation(overrides: Partial<ColabSettings> = {}, offline = false) {
    const clock = new FakeClock()
    const world = new FakeColab(clock)
    world.paidAccount()
    world.offline = offline
    const tokenStore = new MemoryTokenStore({ ...signedInTokens(clock),
      account: { email: 'tester@example.test', tier: 'pro', signedInAt: consent } })
    const settings: ColabSettings = { ...getColabSettings(), maxSimultaneousJobs: 2, parallelSignedInAt: consent, ...overrides }
    const h = createHarness({ pool: true, clock, world, tokenStore, settings })
    setColabSettings(settings)
    setColabService(h.engine)
    const manager = createQueueManager()
    const enqueue = (...ids: string[]): void => {
      manager.addManyToQueue(ids.map(id => buildJobSpec({
        id, name: 'Same capture', trainingTarget: settings.trainingLocation,
        inputAudioPath: h.request(id).job.inputAudioPath, outputAudioPath: h.request(id).job.outputAudioPath,
        copyFinalModelToOutputAudioFolder: true
      })), consent)
    }
    const update = (change: Partial<ColabSettings>): void => {
      setColabSettings({ ...getColabSettings(), ...change })
      h.engine.updateSettings(getColabSettings())
    }
    return { ...h, manager, enqueue, update }
  }

  it.each([1, 2] as const)('rechecks a saved two after offline startup and honors the chosen limit of %i for three jobs', async limit => {
    const { manager, enqueue, engine, world, clock, update } = simulation({}, true)
    await clock.flush()
    await expect(engine.listGpuOptions()).rejects.toThrow('connection')
    expect(engine.getAuthState()).toMatchObject({ account: { tier: 'unknown' } })
    expect(getColabSettings().maxSimultaneousJobs).toBe(2)
    expect(effectiveColabLimit(getColabSettings(), engine.getAuthState())).toBe(1)
    if (limit === 1) update({ maxSimultaneousJobs: 1, parallelSignedInAt: undefined })
    world.offline = false
    await engine.listGpuOptions()
    expect(engine.getAuthState()).toMatchObject({ account: { tier: 'pro' } })
    expect(effectiveColabLimit(getColabSettings(), engine.getAuthState())).toBe(limit)
    enqueue('a', 'b', 'c')
    const processing = manager.startQueue()
    await clock.advance(20_000)
    expect(world.createdCount()).toBe(limit)
    expect(manager.getQueue().filter(job => job.status === 'running')).toHaveLength(limit)
    await clock.advance(300_000)
    await processing
    expect(manager.getQueue().every(job => job.status === 'succeeded')).toBe(true)
    expect(world.createdCount()).toBe(limit)
    await engine.dispose()
  })

  it('serializes creates, overlaps two distinct trainers and finishes three same-name results exactly once', async () => {
    const { manager, enqueue, clock, world, engine, stateStore } = simulation()
    world.createDelayMs = 10_000
    enqueue('first', 'second', 'third')
    const processing = Promise.all([manager.startQueue(), manager.startQueue()])
    await clock.advance(5_000)
    expect(world.createRequests).toHaveLength(1)
    await clock.advance(25_000)
    expect(world.createRequests.map(r => r.accelerator)).toEqual(['L4', 'L4'])
    expect(world.createRequests[1].at - world.createRequests[0].at).toBeGreaterThanOrEqual(10_000)
    expect(world.aliveRuntimes().filter(r => r.trainer && !r.trainer.done)).toHaveLength(2)
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'running', 'queued'])
    expect(parsePool(stateStore.load()).map(slot => slot.job?.jobId)).toEqual(['first', 'second'])
    expect(engine.getStatus().sessions?.map(slot => slot.runtime?.id)).toEqual(world.createRequests.map(r => r.name))
    await clock.advance(190_000)
    await processing
    const jobs = manager.getQueue()
    expect(jobs.map(job => job.status)).toEqual(['succeeded', 'succeeded', 'succeeded'])
    expect(new Set(jobs.map(job => job.publishedModelPath)).size).toBe(3)
    expect(new Set(jobs.map(job => job.workspaceDirectory)).size).toBe(3)
    expect(new Set(jobs.map(job => job.outputRootDir)).size).toBe(3)
    for (const job of jobs) {
      expect(existsSync(job.publishedModelPath ?? '')).toBe(true)
      expect(readFileSync(job.terminalLogPath ?? '', 'utf8')).toContain('Exported model')
      expect(job.esrHistory).toHaveLength(10)
    }
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(3)
    expect(world.createdCount()).toBe(2)
    expect(world.aliveRuntimes()).toHaveLength(1)
    await engine.dispose()
    expect(world.aliveRuntimes()).toHaveLength(0)
  })

  it('allows Both to overlap a local trainer with two GPUs and stops only the requested cloud job', async () => {
    const { manager, enqueue, clock, world, engine } = simulation({ trainingLocation: 'both' })
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    let finish = (): void => undefined
    runNamFullMock.mockImplementation(async (_settings, args, hooks) => {
      hooks.onStarted(123)
      finish = () => { writeNamModel(join(args.outputRootDir, 'model.nam')); hooks.onExit(0) }
      return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
    })
    enqueue('local', 'first', 'second')
    const processing = manager.startQueue()
    await clock.advance(20_000)
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'running', 'running'])
    expect(manager.getCurrentJob('local')?.trainingTarget).toBe('local')
    expect(manager.getCurrentJob('second')?.colab?.gpu).toBe('L4')
    for (const command of [manager.cancelJob, manager.forceStopJob]) {
      for (const args of [[], [undefined], [null], [false], [0], [['first']], [{ jobId: 'first' }], [''], ['   '], [' first '], ['stale']]) {
        await Reflect.apply(command, manager, args)
      }
    }
    await clock.flush()
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'running', 'running'])
    expect(world.aliveRuntimes().filter(runtime => runtime.trainer && !runtime.trainer.done)).toHaveLength(2)
    await manager.cancelJob('second')
    await clock.advance(10_000)
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'running', 'canceled'])
    expect(world.aliveRuntimes()[0].trainer?.done).toBe(false)
    finish()
    await clock.advance(90_000)
    await processing
    expect(manager.getQueue().map(job => job.status)).toEqual(['succeeded', 'succeeded', 'canceled'])
    expect(runNamFullMock).toHaveBeenCalledOnce()
    await engine.dispose()
  })

  it('raises and lowers the limit during work and never steals an assigned job on a location change', async () => {
    const { manager, enqueue, clock, world, engine, update } = simulation({ maxSimultaneousJobs: 1 })
    enqueue('first', 'second', 'third')
    const processing = manager.startQueue()
    await clock.advance(15_000)
    expect(world.createdCount()).toBe(1)
    update({ maxSimultaneousJobs: 2, parallelSignedInAt: consent })
    await clock.advance(15_000)
    expect(world.createdCount()).toBe(2)
    update({ maxSimultaneousJobs: 1 })
    await clock.advance(60_000)
    expect(manager.getQueue().map(job => job.status)).toEqual(['succeeded', 'running', 'queued'])
    trainLocally()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    manager.changeTrainingLocation({ previous: 'colab', location: 'local', approvedJobIds: [] })
    await clock.advance(50_000)
    await processing
    expect(manager.getQueue().map(job => job.trainingTarget)).toEqual(['colab', 'colab', 'local'])
    expect(runNamFullMock).toHaveBeenCalledOnce()
    expect(world.createdCount()).toBe(2)
    await engine.dispose()
  })

  it.each(['TOO_MANY_ACTIVE_RUNTIMES', 'Rate limit', 'Quota exhausted'])('reuses the active GPU in order after %s', async message => {
    const { manager, enqueue, clock, world, engine, stateStore } = simulation()
    enqueue('first')
    const processing = manager.startQueue()
    await clock.advance(10_000)
    world.refuse({ message, status: 9, reason: message })
    enqueue('second', 'third')
    void manager.startQueue()
    await clock.advance(10_000)
    expect(world.createRequests).toHaveLength(2)
    expect(parsePool(stateStore.load())[0].refusal?.retryAt).toBeGreaterThan(clock.now())
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'queued', 'queued'])
    await clock.advance(90_000)
    expect(manager.getQueue().map(job => job.status)).toEqual(['succeeded', 'running', 'queued'])
    await clock.advance(180_000)
    await processing
    expect(manager.getQueue().every(job => job.status === 'succeeded')).toBe(true)
    expect(world.createRequests).toHaveLength(2)
    expect(world.deleted).toHaveLength(0)
    await engine.dispose()
  })

  it('keeps jobs in order on the healthy GPU when no new GPU is eligible', async () => {
    const { manager, enqueue, clock, world, engine } = simulation()
    enqueue('first')
    const processing = manager.startQueue()
    await clock.advance(10_000)
    world.specs = []
    enqueue('second', 'third')
    void manager.startQueue()
    await clock.advance(10_000)
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'queued', 'queued'])
    expect(engine.getStatus().parallelRetryAt).toBeDefined()
    await clock.advance(90_000)
    expect(manager.getQueue().map(job => job.status)).toEqual(['succeeded', 'running', 'queued'])
    await clock.advance(180_000)
    await processing
    expect(manager.getQueue().every(job => job.status === 'succeeded')).toBe(true)
    expect(world.createRequests).toHaveLength(1)
    expect(world.deleted).toHaveLength(0)
    await engine.dispose()
  })

  it('reattaches both exact trainers during restart pause even after reducing the limit', async () => {
    const { manager, enqueue, clock, world, engine, tokenStore, stateStore } = simulation({ releaseOnQuit: false })
    world.addForeignRuntime('runtimes/user')
    enqueue('first', 'second', 'third')
    const processing = manager.startQueue()
    await clock.advance(25_000)
    manager.shutdownSync('quit')
    await engine.dispose()
    await processing
    expect(savedQueue().slice(0, 2).every(job => job.colab?.resumePending)).toBe(true)
    const settings: ColabSettings = { ...getColabSettings(), releaseOnQuit: true, maxSimultaneousJobs: 1 }
    setColabSettings(settings)
    const next = createHarness({ pool: true, tokenStore, stateStore, world, clock, settings })
    setColabService(next.engine)
    const restored = createQueueManager()
    expect(await restored.reattachInterruptedColabJobs()).toEqual(['first', 'second'])
    await clock.advance(10_000)
    expect(restored.getQueue().map(job => job.status)).toEqual(['running', 'running', 'queued'])
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    expect(world.createdCount()).toBe(2)
    await next.engine.dispose()
    expect(world.aliveRuntimes().map(r => r.name)).toEqual(['runtimes/user'])
  })

  it.each([0, 1])('reconnects the original queued trainer after sign-in expires during verification of slot %i', async index => {
    const { manager, enqueue, clock, world, engine, tokenStore, stateStore } = simulation({ releaseOnQuit: false })
    enqueue('first', 'second')
    const processing = manager.startQueue()
    await clock.advance(20_000)
    manager.shutdownSync('quit')
    await engine.dispose()
    await processing
    const next = createHarness({ pool: true, tokenStore, stateStore, world, clock, settings: getColabSettings() })
    setColabService(next.engine)
    const restored = createQueueManager()
    expect(await next.engine.getResumableJobs()).toEqual(['first', 'second'])
    const lookup = world.api.getRuntime
    world.api.getRuntime = async name => {
      if (name === world.createRequests[index].name) throw new ColabApiError('Unauthorized', 401, null)
      return lookup(name)
    }
    restored.watchForColabReattach()
    await clock.advance(35_000)
    expect(restored.getQueue()[index]).toMatchObject({ status: 'queued', colab: { resumePending: true } })
    expect(world.deleted).toEqual([])
    world.api.getRuntime = lookup
    const signing = next.engine.signIn()
    await clock.flush()
    next.fakeAuth.completeSignIn('tester@example.test')
    expect((await signing).status).toBe('signed-in')
    await clock.advance(10_000)
    expect(restored.getQueue().map(job => job.status)).toEqual(['running', 'running'])
    await clock.advance(90_000)
    expect(restored.getQueue().map(job => job.status)).toEqual(['succeeded', 'succeeded'])
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    expect(world.createdCount()).toBe(2)
    await next.engine.dispose()
  })

  it('Resume Queue keeps checking an unreachable second trainer and never launches a duplicate', async () => {
    const { manager, enqueue, clock, world, engine, tokenStore, stateStore } = simulation({ releaseOnQuit: false })
    enqueue('first', 'second')
    const processing = manager.startQueue()
    await clock.advance(20_000)
    manager.shutdownSync('quit')
    await engine.dispose()
    await processing
    const lookup = world.api.getRuntime
    let checks = 0
    world.api.getRuntime = async name => {
      if (name === world.createRequests[1].name) {
        checks++
        throw new TypeError('fetch failed')
      }
      return lookup(name)
    }
    const next = createHarness({ pool: true, tokenStore, stateStore, world, clock, settings: getColabSettings() })
    setColabService(next.engine)
    const restored = createQueueManager()
    expect(await restored.reattachInterruptedColabJobs()).toEqual(['first'])
    const resuming = restored.resumeQueue()
    await clock.advance(25_000)
    expect(checks).toBeGreaterThan(4)
    expect(world.createdCount()).toBe(2)
    expect(parsePool(stateStore.load())[1].job?.jobId).toBe('second')
    world.api.getRuntime = lookup
    await clock.advance(100_000)
    await resuming
    expect(restored.getQueue().map(job => job.status)).toEqual(['succeeded', 'succeeded'])
    expect(world.cells.filter(cell => cell.kind === 'training')).toHaveLength(2)
    expect(world.createdCount()).toBe(2)
    await next.engine.dispose()
  })

  it('wakes only after the account cooldown and doubles the rate limit for a second refusal', async () => {
    const { manager, enqueue, clock, world, engine, stateStore } = simulation()
    world.epochMs = 300_000
    enqueue('first')
    const processing = manager.startQueue()
    await clock.advance(10_000)
    world.refuse({ message: 'Rate limit', status: 429 }, 2)
    enqueue('second')
    void manager.startQueue()
    await clock.advance(899_000)
    expect(world.createRequests).toHaveLength(2)
    await clock.advance(2000)
    expect(world.createRequests).toHaveLength(3)
    const refusal = parsePool(stateStore.load())[0].refusal
    expect(refusal?.attempt).toBe(2)
    expect(refusal?.retryAt).toBe(world.createRequests[2].at + 1_800_000)
    await clock.advance(1_800_000)
    expect(world.createdCount()).toBe(2)
    await engine.dispose()
    await processing
  })

  it('reclaims only a canceled late second allocation while the first continues', async () => {
    const { manager, enqueue, clock, world, engine, stateStore, update } = simulation()
    world.addForeignRuntime('runtimes/user')
    world.createDelayMs = 30_000
    enqueue('first', 'second', 'third')
    const processing = manager.startQueue()
    await clock.advance(40_000)
    expect(world.createRequests).toHaveLength(2)
    update({ maxSimultaneousJobs: 1 })
    await clock.advance(5000)
    expect(parsePool(stateStore.load())[1].pendingCreate?.jobId).toBe('second')
    await clock.advance(60_000)
    expect(world.deleted).toEqual([world.createRequests[1].name])
    expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'queued', 'queued'])
    await clock.advance(200_000)
    await processing
    expect(world.createRequests).toHaveLength(2)
    expect(manager.getQueue().every(job => job.status === 'succeeded')).toBe(true)
    await engine.dispose()
    expect(world.aliveRuntimes().map(r => r.name)).toEqual(['runtimes/user'])
  })
})

describe('Both routing', () => {
  beforeEach(() => setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, trainingLocation: 'both' }))
  const both = (id: string): JobSpec => buildJobSpec({ id, name: id, trainingTarget: 'both' })

  it.each([true, false])('keeps a real pending allocation behind the restart barrier with releaseOnQuit=%s', async releaseOnQuit => {
    const settings = { ...getColabSettings(), releaseOnQuit }
    setColabSettings(settings)
    const first = createHarness({ settings })
    const { clock, world, stateStore, tokenStore } = first
    setColabService(first.engine)
    const auth = first.engine.getAuthState()
    if (auth.status !== 'signed-in') throw new Error('Expected a fake sign-in')
    world.createDelayMs = 2 * 60_000
    const manager = createQueueManager()
    manager.addToQueue(both('pending'), undefined, auth.account.signedInAt)
    const running = manager.startQueue()
    await clock.advance(5_000)
    expect(world.createRequests).toHaveLength(1)
    manager.shutdownSync('quit')
    expect(savedQueue()[0]).toMatchObject({ awaitingColabRelease: true, trainingTarget: 'both' })
    await clock.runUntil(first.engine.dispose())
    await running
    const second = createHarness({ clock, world, stateStore, tokenStore, settings })
    setColabService(second.engine)
    await second.engine.whenReady()
    const restored = createQueueManager()
    restored.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    await restored.resumeQueue()
    await clock.advance(60_000)
    expect(runNamFullMock).not.toHaveBeenCalled()
    expect(world.deleted).toEqual([])
    await clock.advance(2 * 60_000)
    expect(world.deleted).toEqual([world.createRequests[0].name])
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('succeeded'))
    expect(runNamFullMock).toHaveBeenCalledOnce()
    expect(world.uploads).toHaveLength(0)
    await clock.runUntil(second.engine.dispose())
  })

  it.each(['case', 'link'])('never publishes a concurrent Colab copy as a missing local model through a %s alias', async alias => {
    const root = join(mockPaths.userDataPath, 'Captures')
    mkdirSync(root, { recursive: true })
    const alternateCase = join(mockPaths.userDataPath, 'captures')
    const audioRoot = alias === 'link' ? join(mockPaths.userDataPath, 'Recording')
      : existsSync(alternateCase) ? alternateCase : root
    if (alias === 'link') symlinkSync(root, audioRoot, process.platform === 'win32' ? 'junction' : 'dir')
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    let exit = (): void => undefined
    runNamFullMock.mockImplementation(async (_settings, _args, hooks) => {
      hooks.onStarted(10)
      exit = () => hooks.onExit(0)
      return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
    })
    service.onRun = run => trainOnColab(service, run)
    manager.addManyToQueue(['a', 'b'].map(id => buildJobSpec({ id, name: 'Same capture', outputRootDir: root,
      outputAudioPath: join(audioRoot, 'capture.wav'), copyFinalModelToOutputAudioFolder: true })), consent)
    const running = manager.startQueue()
    const [local, remote] = manager.getQueue()
    await vi.waitFor(() => {
      expect(local.status).toBe('running')
      expect(remote.status).toBe('succeeded')
    })
    const copied = remote.publishedModelPath ?? ''
    expect(dirname(copied)).toBe(audioRoot)
    const model = readFileSync(copied)
    exit()
    await running
    expect(local).toMatchObject({ status: 'failed', errorCategory: 'missing_model_artifact' })
    expect(readFileSync(join(root, basename(copied)))).toEqual(model)
    expect(basename(copied)).toMatch(/ - Colab\.nam$/)
  })

  it.each([
    { copy: false, cloudFirst: true }, { copy: false, cloudFirst: false },
    { copy: true, cloudFirst: true }, { copy: true, cloudFirst: false }
  ])('Preview 39 duplicate Colab drafts: isolated RTX 3060 and L4 results, copy=$copy cloudFirst=$cloudFirst', async ({ copy, cloudFirst }) => {
    const root = join(mockPaths.userDataPath, 'same-root')
    const old = buildJobSpec({ name: 'Same capture', trainingTarget: 'colab', outputRootDir: root,
      outputAudioPath: join(root, 'capture.wav'), copyFinalModelToOutputAudioFolder: copy })
    const original = join(root, '2026-12-01-00-00-00-colab', 'Same capture.nam')
    writeNamModel(original, [39])
    const drafts = ['copy-a', 'copy-b'].map(id => normalizeJobSpec({ ...old, id }))
    expect(drafts.every(draft => !draft.trainingTarget)).toBe(true)
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    inspectTorchRuntimeMock.mockResolvedValue({ deviceName: 'NVIDIA RTX 3060', cudaAvailable: true, cudaDeviceCount: 1 })
    let finishLocal = (): void => undefined
    runNamFullMock.mockImplementation(async (_settings, args, hooks) => {
      hooks.onStarted(3060)
      finishLocal = () => { writeNamModel(join(args.outputRootDir, 'model.nam'), [3060]); hooks.onExit(0) }
      return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
    })
    service.onRun = run => run.handlers.onStarted({ runtime: { id: 'gpu', gpu: 'L4', startedAt: consent }, resumed: false })
    manager.addManyToQueue(drafts, consent)
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'running']))
    const [local, remote] = manager.getQueue()
    const [run] = service.runs
    expect(run.request.jobId).toBe('copy-b')
    const finishCloud = (): void => {
      writeNamModel(join(run.request.outputRootDir, '2020-01-01-00-00-00', 'model.nam'), [4])
      run.settle(colabResult('completed', { gpu: 'L4' }))
    }
    if (cloudFirst) {
      finishCloud()
      await vi.waitFor(() => expect(remote.status).toBe('succeeded'))
      finishLocal()
    } else {
      finishLocal()
      await vi.waitFor(() => expect(local.status).toBe('succeeded'))
      finishCloud()
    }
    await processing
    expect(runNamFullMock).toHaveBeenCalledOnce()
    expect(service.runs).toHaveLength(1)
    expect(local.workspaceDirectory).not.toBe(remote.workspaceDirectory)
    expect(local.publishedModelPath).not.toBe(remote.publishedModelPath)
    expect(local.trainingTarget).toBe('local')
    expect(remote.trainingTarget).toBe('colab')
    expect(local.deviceSummary?.deviceName).toBe('NVIDIA RTX 3060')
    expect(remote.deviceSummary?.deviceName).toBe('L4 (Google Colab)')
    expect(remote.colab?.gpu).toBe('L4')
    expect(dirname(remote.publishedModelPath ?? '') === root).toBe(copy)
    for (const [index, job] of [local, remote].entries()) {
      expect(job.status).toBe('succeeded')
      expect(JSON.parse(readFileSync(job.publishedModelPath ?? '', 'utf8')).weights).toEqual([index ? 4 : 3060])
      if (copy) expect(dirname(job.publishedModelPath ?? '')).toBe(root)
    }
    expect(JSON.parse(readFileSync(original, 'utf8')).weights).toEqual([39])
  })

  it('requires fresh consent, access and authentication for individual and mixed queue actions', async () => {
    const manager = createQueueManager()
    await expect(manager.validateJobCanTrain(both('one'))).rejects.toThrow('Confirm')
    expect(() => manager.addManyToQueue([buildJobSpec(), both('one')], 'old')).toThrow('Confirm')
    service.auth = { status: 'signed-out' }
    await expect(manager.validateJobCanTrain(both('one'), consent)).rejects.toThrow('Sign in')
    expect(() => manager.addToQueue(both('one'), undefined, consent)).toThrow('Sign in')
    expect(manager.getQueue()).toEqual([])
  })

  it('shares the readiness probe, prefers local on a tie and claims once across racing starts', async () => {
    const manager = createQueueManager()
    trainLocally()
    detectNamVersionMock.mockResolvedValue('0.13.0')
    manager.addManyToQueue([both('one'), both('two'), both('three')], consent)
    service.onRun = run => {
      expect(savedQueue().slice(0, 2).map(job => job.trainingTarget)).toEqual(['local', 'colab'])
      service.emitStatus({ phase: 'starting-runtime', jobId: run.request.jobId })
    }
    const processing = Promise.all([manager.startQueue(), manager.startQueue(), manager.startQueue()])
    await vi.waitFor(() => expect(manager.getQueue()[2].status).toBe('succeeded'))
    expect(service.runs[0].request.localReady?.aborted).toBe(false)
    trainOnColab(service, service.runs[0])
    await processing
    expect(detectNamVersionMock).toHaveBeenCalledTimes(1)
    expect(runNamFullMock).toHaveBeenCalledTimes(2)
    expect(service.runs.map(run => run.request.jobId)).toEqual(['two'])
    expect(savedQueue().map(job => job.trainingTarget)).toEqual(['local', 'colab', 'local'])
    expect(savedQueue().every(job => job.status === 'succeeded' && !job.frozenJob.trainingTarget)).toBe(true)
  })

  it('runs a single Both job locally after a restart and never uploads after a sign-in change', async () => {
    const manager = createQueueManager()
    manager.addToQueue(both('one'), undefined, consent)
    const restored = createQueueManager()
    restored.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    await restored.startQueue()
    expect(restored.getQueue()[0]).toMatchObject({ status: 'queued', trainingTarget: 'both', uploadSignedInAt: consent })
    await restored.resumeQueue()
    // Resume schedules the worker. A job can report success before that
    // worker has released the local lane for the next batch.
    await vi.waitFor(() => {
      expect(restored.getQueue()[0].status).toBe('succeeded')
      expect(restored.isQueueProcessing()).toBe(false)
    })
    restored.addManyToQueue([both('two'), both('three')], consent)
    service.auth = { status: 'signed-in', account: { signedInAt: 'changed', email: null, tier: 'pro' } }
    await restored.startQueue()
    expect(service.runs).toHaveLength(0)
    expect(runNamFullMock).toHaveBeenCalledTimes(3)
  })

  it('returns an unassigned Both wait to local-first dispatch after a clean quit', async () => {
    const manager = createQueueManager()
    manager.addToQueue(both('waiting'), undefined, consent)
    service.onRun = run => service.emitStatus({ jobId: run.request.jobId, phase: 'waiting-for-capacity' })
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(service.activeRun?.request.jobId).toBe('waiting'))
    expect(manager.getQueue()[0]).toMatchObject({ trainingTarget: 'colab', status: 'queued' })
    manager.shutdownSync('quit')
    expect(service.activeRun?.request.cancelSignal?.aborted).toBe(true)
    service.activeRun?.settle(colabResult('canceled'))
    await processing
    expect(savedQueue()[0]).toMatchObject({ trainingTarget: 'both', uploadSignedInAt: consent, status: 'queued' })
    const restored = createQueueManager()
    restored.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    await restored.resumeQueue()
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('succeeded'))
    expect(runNamFullMock).toHaveBeenCalledTimes(1)
    expect(service.runs).toHaveLength(1)
  })

  it('recovers old clean-quit records with cleared wait flags, keeping assigned and reconnecting jobs pinned', () => {
    const manager = createQueueManager()
    manager.addToQueue(both('waiting'), undefined, consent)
    const [saved] = savedQueue()
    const base = { ...saved, trainingTarget: 'colab', errorCategory: null }
    writeFileSync(queuePath(), JSON.stringify([
      base,
      { ...base, jobId: 'assigned', colab: { gpu: 'L4' } },
      { ...base, jobId: 'resuming', colab: { resumePending: true } },
      { ...base, jobId: 'started', startedAt: consent },
      { ...base, jobId: 'restarting', colab: { restartCount: 1 } }
    ]))
    expect(createQueueManager().getQueue().map(runtime => runtime.trainingTarget))
      .toEqual(['both', 'colab', 'colab', 'colab', 'colab'])
  })

  it.each(['both', 'colab'] as const)('aborts the exact %s attempt on unqueue even when the service ignores cancelJob', async trainingTarget => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: trainingTarget, enabled: true })
    const manager = createQueueManager()
    service.answersCancel = false
    service.onRun = run => run.request.cancelSignal?.addEventListener('abort', () => run.settle(colabResult('canceled')))
    manager.addToQueue(buildJobSpec({ id: 'removed', trainingTarget }), undefined, consent)
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(service.runs).toHaveLength(1))
    expect(manager.unqueueJob('removed')).not.toHaveProperty('trainingTarget')
    expect(service.runs[0].request.cancelSignal?.aborted).toBe(true)
    await processing
    expect(manager.getQueue()).toEqual([])
    expect(runNamFullMock).not.toHaveBeenCalled()
  })

  it.each([null, '0.12.0'])('uses only the single Colab lane with local NAM %s', async version => {
    const manager = createQueueManager()
    detectNamVersionMock.mockResolvedValue(version)
    service.onRun = run => trainOnColab(service, run)
    manager.addManyToQueue([both('one'), both('two')], consent)
    await manager.startQueue()
    expect(service.runs.map(run => run.request.jobId)).toEqual(['one', 'two'])
    expect(service.maxConcurrentRuns).toBe(1)
    expect(service.runs.every(run => !run.request.mayUseLocalLane?.())).toBe(true)
    expect(runNamFullMock).not.toHaveBeenCalled()
  })

  it('does not dispatch an unqueued job when a pending NAM probe returns', async () => {
    const manager = createQueueManager()
    let finishProbe: (version: string) => void = () => undefined
    detectNamVersionMock.mockImplementation(() => new Promise<string>(resolve => { finishProbe = resolve }))
    manager.addToQueue(both('one'), undefined, consent)
    const running = manager.startQueue()
    expect(manager.unqueueJob('one')).not.toHaveProperty('trainingTarget')
    finishProbe('0.13.0')
    await running
    expect(runNamFullMock).not.toHaveBeenCalled()
    expect(service.runs).toHaveLength(0)
  })

  it('ignores old recipe choices and waits for a clean handoff before starting locally', async () => {
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    manager.addManyToQueue([both('one'), buildJobSpec({ id: 'local', trainingTarget: 'local' })], consent)
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(service.runs[0].request.localReady?.aborted).toBe(true))
    const waiting = service.runs[0]
    expect(waiting.request.jobId).toBe('local')
    expect(runNamFullMock).toHaveBeenCalledTimes(1)
    expect(savedQueue()[1]).toMatchObject({ status: 'queued', trainingTarget: 'colab' })
    waiting.settle(colabResult('fallback-to-local', { gpu: null, message: 'Local ready.' }))
    await processing
    expect(runNamFullMock).toHaveBeenCalledTimes(2)
    expect(existsSync(waiting.request.workspaceDir)).toBe(false)
    expect(savedQueue()[1]).toMatchObject({ status: 'succeeded', trainingTarget: 'local' })
  })

  it('keeps pinned assignments and lets a faster Colab lane take the next independent job', async () => {
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    let finish = (): void => undefined
    runNamFullMock.mockImplementation(async (_settings, args, hooks) => {
      hooks.onStarted(123)
      finish = (): void => {
        writeNamModel(join(args.outputRootDir, 'model.nam'))
        hooks.onExit(0)
      }
      return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
    })
    service.onRun = run => trainOnColab(service, run)
    manager.addManyToQueue([buildJobSpec({ id: 'local', trainingTarget: 'local' }), buildJobSpec(), both('last')], consent)
    const processing = manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue().map(job => job.status)).toEqual(['running', 'succeeded', 'succeeded']))
    finish()
    await processing
    expect(service.runs.map(run => run.request.jobId)).toEqual(['colab-job', 'last'])
    expect(service.maxConcurrentRuns).toBe(1)
    expect(runNamFullMock).toHaveBeenCalledTimes(1)
  })

  it('never moves an interrupted Colab run to local, even on a fallback response', async () => {
    const manager = createQueueManager()
    manager.addToQueue(both('one'), undefined, consent)
    const [saved] = savedQueue()
    writeFileSync(queuePath(), JSON.stringify([{ ...saved, status: 'running', trainingTarget: 'colab', startedAt: consent }]))
    const restored = createQueueManager()
    restored.setKnownNamVersion(defaultSettings, '0.13.0')
    service.getResumableJobs = async () => ['one']
    service.onRun = run => run.settle(colabResult('fallback-to-local'))
    expect(await restored.reattachInterruptedColabJobs()).toEqual(['one'])
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('failed'))
    expect(service.runs[0].request.localReady).toBeUndefined()
    expect(runNamFullMock).not.toHaveBeenCalled()
  })
})

describe('waiting for a Colab GPU', () => {
  it('shows the job as waiting, not failed, and lets local jobs behind it train meanwhile', async () => {
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    const nextRetryAt = '2026-12-10T10:15:00.000Z'
    service.onRun = (run) => service.emitStatus({
      phase: 'waiting-for-capacity', jobId: run.request.jobId, message: 'Colab has no free GPU right now. Trying again at 10:15.',
      nextRetryAt, attempt: 2, guidance: { code: 'quota-exhausted', severity: 'info', title: 'Free GPU quota used up', body: 'NAM-BOT keeps trying.' }
    })
    trainLocally()
    manager.addManyToQueue([buildJobSpec({ id: 'colab-first' }), buildJobSpec({ id: 'local-second', trainingTarget: 'local' })], consent)
    const colabStatuses: string[] = []
    manager.on('jobUpdated', (runtime: JobRuntimeState) => { if (runtime.jobId === 'colab-first') colabStatuses.push(runtime.status) })

    const running = manager.startQueue()
    manager.changeTrainingLocation({ previous: 'colab', location: 'both', signedInAt: consent, approvedJobIds: [] })
    await vi.waitFor(() => expect(manager.getQueue()[1].status).toBe('succeeded'))

    const waiting = manager.getQueue()[0]
    expect(waiting.status).toBe('queued')
    expect(waiting.errorCategory).toBe('colab_waiting_for_gpu')
    expect(waiting.startedAt).toBeUndefined()
    expect(waiting.colab).toMatchObject({ waitingForGpu: true, phase: 'waiting-for-capacity', nextRetryAt, attempt: 2, guidance: { code: 'quota-exhausted' } })
    expect(waiting.logSummary?.latestStructuredLine).toBe('Colab has no free GPU right now. Trying again at 10:15.')
    expect(manager.isQueueProcessing()).toBe(true)
    expect(savedQueue()[0].status).toBe('queued')

    const run = service.activeRun
    if (!run) throw new Error('The Colab job was not handed to the service')
    trainOnColab(service, run)
    await running

    expect(manager.getQueue().map((runtime) => runtime.status)).toEqual(['succeeded', 'succeeded'])
    expect(colabStatuses).not.toContain('failed')
    expect(manager.getQueue()[0].colab).toMatchObject({ waitingForGpu: false, nextRetryAt: null })
    expect(manager.isQueueProcessing()).toBe(false)
  })

  it('stops asking Colab when a waiting job is returned to drafts, and moves on to the next Colab job', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => {
      if (run.request.jobId === 'second') trainOnColab(service, run)
      else service.emitStatus({ phase: 'waiting-for-capacity', jobId: run.request.jobId, message: 'Waiting for a Colab GPU', nextRetryAt: null })
    }
    manager.addManyToQueue([buildJobSpec({ id: 'first' }), buildJobSpec({ id: 'second' })], consent)

    const running = manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].colab?.waitingForGpu).toBe(true))
    const workspace = manager.getQueue()[0].workspaceDirectory ?? ''
    expect(existsSync(workspace)).toBe(true)
    expect(manager.unqueueJob('first')).toMatchObject({ id: 'first' })
    await running

    expect(service.cancelCalls).toEqual(['first'])
    expect(existsSync(workspace)).toBe(false)
    expect(manager.getQueue().map((runtime) => [runtime.jobId, runtime.status])).toEqual([['second', 'succeeded']])
  })

  it('unqueues a pending local version check and redirects the next job to Colab', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
    const manager = createQueueManager()
    let finishProbe: (version: string) => void = () => undefined
    detectNamVersionMock.mockImplementation(() => new Promise<string>((resolve) => { finishProbe = resolve }))
    service.onRun = (run: FakeRun): void => {
      service.emitStatus({ phase: 'waiting-for-capacity', jobId: run.request.jobId, message: 'Waiting for a Colab GPU' })
    }
    manager.addManyToQueue([buildJobSpec({ id: 'local', trainingTarget: 'local' }), buildJobSpec()], consent)

    const running = manager.startQueue()
    manager.changeTrainingLocation({ previous: 'local', location: 'colab', signedInAt: consent, approvedJobIds: ['local', 'colab-job'] })
    await vi.waitFor((): void => {
      expect(detectNamVersionMock).toHaveBeenCalledTimes(1)
      expect(manager.getQueue()[1].colab?.waitingForGpu).toBe(true)
    })
    const workspace = service.runs[0].request.workspaceDir
    expect(existsSync(workspace)).toBe(true)
    const drafts = manager.unqueueAll()
    finishProbe('0.13.0')
    await running

    expect(drafts.map((job: JobSpec): string => job.id)).toEqual(['local', 'colab-job'])
    expect(runNamFullMock).not.toHaveBeenCalled()
    expect(service.cancelCalls).toEqual(['colab-job'])
    expect(existsSync(workspace)).toBe(false)
    expect(savedQueue()).toEqual([])
    expect(manager.isQueueProcessing()).toBe(false)
  })
})

describe('falling back to local training', () => {
  it('preserves a waiting fallback across restart and drops even a matching sign-in approval', async () => {
    const manager = createQueueManager()
    const job = manager.addToQueue(buildJobSpec(), undefined, consent)
    const fallback = { at: consent, reason: 'Capacity timeout' }
    writeFileSync(queuePath(), JSON.stringify([{ ...job, trainingTarget: 'local', colab: { fallback } }]))
    const restored = createQueueManager()
    expect(savedQueue()[0]).toMatchObject({ trainingTarget: 'local', colab: { fallback } })
    expect(savedQueue()[0].uploadSignedInAt).toBeUndefined()
    expect(() => restored.changeTrainingLocation({ previous: 'colab', location: 'colab', approvedJobIds: [], signedInAt: consent })).toThrow('queue changed')
    restored.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    await restored.resumeQueue()
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('succeeded'))
    expect(service.runs).toHaveLength(0)
    expect(restored.getQueue()[0].colab?.fallback).toEqual(fallback)
  })

  it('trains the job locally when Colab gives no GPU in time, and the record says so', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: true, maxQueueWaitMinutes: 30, fallbackToLocal: true })
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    service.onRun = (run) => run.settle(colabResult('fallback-to-local', { message: 'Colab did not provide a GPU within 30 minutes', gpu: null }))
    const job = buildJobSpec()
    manager.addToQueue(job, undefined, consent)

    await manager.startQueue()

    const [runtime] = manager.getQueue()
    expect(runNamFullMock).toHaveBeenCalledTimes(1)
    expect(runNamFullMock.mock.calls[0][1].outputRootDir).toBe(job.outputRootDir)
    expect(runtime.status).toBe('succeeded')
    expect(runtime.trainingTarget).toBe('local')
    expect(runtime.frozenJob.trainingTarget).toBeUndefined()
    expect(runtime.colab?.fallback?.reason).toBe('Colab did not provide a GPU within 30 minutes.')
    expect(runtime.userMessages).toContain('Colab did not provide a GPU within 30 minutes. This job will train on this computer instead.')
    expect(runtime.publishedModelPath).toBe(join(job.outputRootDir, 'Colab Capture.nam'))
    expect(savedQueue()[0]).toMatchObject({ trainingTarget: 'local', colab: { fallback: { reason: 'Colab did not provide a GPU within 30 minutes.' } } })
    expect(manager.isQueueProcessing()).toBe(false)
  })

  it('fails honestly when the fallback is due but this computer cannot train', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => run.settle(colabResult('fallback-to-local', { message: 'Colab did not provide a GPU within 30 minutes.', gpu: null }))
    manager.addToQueue(buildJobSpec(), undefined, consent)

    await manager.startQueue()

    const [runtime] = manager.getQueue()
    expect(runNamFullMock).not.toHaveBeenCalled()
    expect(runtime.status).toBe('failed')
    expect(runtime.errorCategory).toBe('colab_gpu_unavailable')
    expect(runtime.userMessages.at(-1)).toContain('cannot train on this computer either')
    expect(runtime.finishedAt).toBeTruthy()
  })

  it('reports why Colab failed, with its guidance, and goes on with the next job', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => {
      if (run.request.jobId === 'second') trainOnColab(service, run)
      else run.settle(colabResult('failed', {
        message: 'Google asked NAM-BOT to sign in again.',
        guidance: { code: 'reauth-required', severity: 'error', title: 'Sign in again', body: 'Open Settings and sign in to Google.' }
      }))
    }
    manager.addManyToQueue([buildJobSpec({ id: 'first' }), buildJobSpec({ id: 'second' })], consent)

    await manager.startQueue()

    const [first, second] = manager.getQueue()
    expect(first).toMatchObject({ status: 'failed', errorCategory: 'colab_failed', colab: { guidance: { code: 'reauth-required' } } })
    expect(first.userMessages.at(-1)).toBe('Colab training failed: Google asked NAM-BOT to sign in again. Sign in again: Open Settings and sign in to Google.')
    expect(second.status).toBe('succeeded')
  })

  it('blocks disconnected jobs at launch even with local capacity fallback enabled', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: true, fallbackToLocal: true, maxQueueWaitMinutes: 5 })
    const manager = createQueueManager()
    manager.addToQueue(buildJobSpec(), undefined, consent)
    service.auth = { status: 'signed-out' }
    await manager.startQueue()
    expect(manager.getQueue()[0]).toMatchObject({ status: 'queued', trainingTarget: 'colab' })
    expect(service.runs).toHaveLength(0)
  })

  it('holds queued jobs without failing them when Colab training is switched off', async () => {
    const manager = createQueueManager()
    manager.addToQueue(buildJobSpec(), undefined, consent)
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: false })
    await manager.startQueue()
    expect(manager.getQueue()[0]).toMatchObject({ status: 'queued' })
    expect(service.runs).toHaveLength(0)
  })
})

describe('stopping a Colab job', () => {
  it('cancels a running job through the service and records a user stop', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => {
      service.emitStatus({ phase: 'starting-runtime', jobId: run.request.jobId, message: 'Starting the Colab runtime' })
      run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
    }
    manager.addToQueue(buildJobSpec(), undefined, consent)

    const running = manager.startQueue()
    await vi.waitFor(() => expect(manager.getCurrentJob('colab-job')?.status).toBe('running'))
    await manager.cancelJob('colab-job')
    await running

    expect(service.cancelCalls).toEqual(['colab-job'])
    const [runtime] = manager.getQueue()
    expect(runtime).toMatchObject({ status: 'canceled', errorCategory: 'stopped_by_user', stopMode: 'graceful' })
    expect(runtime.userMessages.at(-1)).toBe('Training on Colab was stopped by user request.')
    expect(manager.getCurrentJob('colab-job')).toBeNull()
    expect(manager.isQueueProcessing()).toBe(false)
  })

  it('ends a force-stopped job at once even when Colab does not answer', async () => {
    const manager = createQueueManager()
    service.answersCancel = false
    service.onRun = (run) => run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
    manager.addToQueue(buildJobSpec(), undefined, consent)

    const running = manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('running'))
    await manager.forceStopJob('colab-job')

    const [runtime] = manager.getQueue()
    expect(runtime).toMatchObject({ status: 'canceled', errorCategory: 'force_stopped' })
    expect(service.cancelCalls).toEqual(['colab-job'])
    // A late answer from Colab changes nothing.
    service.activeRun?.handlers.onTerminalData('late output\n')
    service.activeRun?.settle(colabResult('completed'))
    await running
    expect(manager.getQueue()[0]).toMatchObject({ status: 'canceled', errorCategory: 'force_stopped' })
  })

  it('marks a run stopped by Colab itself, such as a released runtime, as canceled with the reason', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => {
      run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
      run.settle(colabResult('canceled', { message: 'The Colab runtime was released from Settings.' }))
    }
    manager.addToQueue(buildJobSpec(), undefined, consent)

    await manager.startQueue()

    expect(manager.getQueue()[0]).toMatchObject({ status: 'canceled', errorCategory: 'colab_runtime_released' })
    expect(manager.getQueue()[0].userMessages.at(-1)).toContain('released from Settings')
  })

  it.each(['single', 'packed'])('offers live export and Save & stop from %s Colab checkpoints', async (kind: string): Promise<void> => {
    const manager = createQueueManager()
    const job = buildJobSpec()
    let activeRun: FakeRun | null = null
    service.onRun = (run) => {
      activeRun = run
      // Mirrored by the service once the remote trainer is ready and has a checkpoint.
      mkdirSync(join(run.request.workspaceDir, 'training-controls'), { recursive: true })
      writeFileSync(join(run.request.workspaceDir, 'training-controls', 'ready.json'), '{}')
      const checkpoints = join(run.request.workspaceDir, 'colab-resume', 'outputs', '2020-01-01-00-00-00', 'lightning_logs', 'version_0', 'checkpoints')
      mkdirSync(checkpoints, { recursive: true })
      const filename = kind === 'single' ? '0000_10_1.000e-3_1.000e-6.ckpt' : 'channels_8.ckpt'
      writeFileSync(join(checkpoints, filename), 'checkpoint')
      if (kind === 'packed') {
        writeFileSync(join(checkpoints, 'packed_best.json'), JSON.stringify({
          submodels: [{ submodel_index: 0, submodel_name: 'channels_8', best_metric: 0.001, checkpoint_path: `/content/checkpoints/${filename}` }]
        }))
      }
      run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
    }
    requestTrainingControlMock.mockImplementation(async (workspace, action, isActive) => {
      expect(isActive()).toBe(true)
      const modelPath = join(workspace, 'snapshot.nam')
      if (action === 'export') writeNamModel(modelPath)
      else if (activeRun) {
        writeNamModel(join(activeRun.request.outputRootDir, '2020-01-01-00-00-00', 'model.nam'))
        activeRun.settle(colabResult('completed'))
      }
      return { modelPath, epoch: 10 }
    })
    manager.addToQueue(job, undefined, consent)

    const running = manager.startQueue()
    await vi.waitFor(() => expect(manager.getCurrentJob(job.id)?.trainingControlReady).toBe(true))
    await vi.waitFor(() => expect(manager.getCurrentJob(job.id)?.checkpointSummary?.bestCheckpointPath).toBeTruthy())
    expect(existsSync(manager.getCurrentJob(job.id)?.checkpointSummary?.bestCheckpointPath ?? '')).toBe(true)
    expect(manager.getCurrentJob(job.id)?.resolvedRunDirectory).toBeFalsy()
    const destination = join(job.outputRootDir, 'colab-snapshot.nam')
    await manager.exportTrainingModel(job.id, destination, true)
    await running

    expect(requestTrainingControlMock.mock.calls.map((call) => call[1])).toEqual(['export', 'finish'])
    expect(existsSync(destination)).toBe(true)
    expect(manager.getQueue()[0]).toMatchObject({ status: 'succeeded', finishedEarly: true })
    expect(manager.getQueue()[0].resolvedRunDirectory).toBe(join(service.runs[0].request.outputRootDir, '2020-01-01-00-00-00'))
  })
})

describe('several Colab jobs', () => {
  it('runs queued Colab jobs back to back, one at a time, in queue order', async () => {
    const manager = createQueueManager()
    const order: string[] = []
    service.onRun = (run) => {
      order.push(run.request.jobId)
      // Finish on a later tick so an overlapping hand-over would be caught.
      setTimeout(() => trainOnColab(service, run), 5)
    }
    manager.addManyToQueue([buildJobSpec({ id: 'one', name: 'One' }), buildJobSpec({ id: 'two', name: 'Two' }), buildJobSpec({ id: 'three', name: 'Three' })], consent)

    await manager.startQueue()

    expect(order).toEqual(['one', 'two', 'three'])
    expect(service.maxConcurrentRuns).toBe(1)
    const queue = manager.getQueue()
    expect(queue.map((runtime) => runtime.status)).toEqual(['succeeded', 'succeeded', 'succeeded'])
    expect(queue.every((runtime) => !runtime.userMessages.some((message) => message.includes('already running')))).toBe(true)
    // Every run has its own workspace and its own model.
    expect(new Set(queue.map((runtime) => runtime.workspaceDirectory)).size).toBe(3)
    expect(queue.map((runtime) => basename(runtime.publishedModelPath ?? ''))).toEqual(['One.nam', 'Two.nam', 'Three.nam'])
    expect(queue.every((runtime) => existsSync(runtime.publishedModelPath ?? ''))).toBe(true)
  })

  it('trains a Colab job and a local job side by side', async () => {
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    let exitLocal: (code: number) => void = () => undefined
    runNamFullMock.mockImplementation(async (_settings, args, hooks) => {
      writeNamModel(join(args.outputRootDir, 'model.nam'))
      exitLocal = hooks.onExit
      hooks.onStarted(4321)
      return { cancel: vi.fn(), forceKill: vi.fn(async () => true), forceKillSync: vi.fn() }
    })
    service.onRun = (run) => run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
    const sharedOutput = join(mockPaths.userDataPath, 'shared-models')
    manager.addManyToQueue([
      buildJobSpec({ id: 'on-colab', name: 'On Colab', outputRootDir: sharedOutput }),
      buildJobSpec({ id: 'on-this-computer', name: 'On This Computer', trainingTarget: 'local', outputRootDir: sharedOutput })
    ], consent)

    const running = manager.startQueue()
    manager.changeTrainingLocation({ previous: 'colab', location: 'both', signedInAt: consent, approvedJobIds: [] })
    await vi.waitFor(() => expect(manager.getQueue().map((runtime) => runtime.status)).toEqual(['running', 'running']))
    expect(manager.getCurrentJob()?.jobId).toBe('on-this-computer')
    expect(manager.getCurrentJob('on-colab')?.status).toBe('running')
    const run = service.activeRun
    if (!run) throw new Error('The Colab job was not handed to the service')
    trainOnColab(service, run)
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('succeeded'))
    expect(manager.getQueue()[1].status).toBe('running')
    exitLocal(0)
    await running
    await vi.waitFor(() => expect(manager.getQueue()[1].status).toBe('succeeded'))

    // Sharing an output folder never mixes up the two runs' models.
    const [colab, local] = manager.getQueue()
    expect(colab.publishedModelPath).toBe(join(run.request.outputRootDir, '2020-01-01-00-00-00', 'On Colab.nam'))
    expect(local.publishedModelPath).toBe(join(sharedOutput, 'On This Computer.nam'))
    expect(local.status).toBe('succeeded')
  })
})

describe('app quit and restart with a Colab job in flight', () => {
  function startColabTraining(manager: QueueManager): Promise<void> {
    service.onRun = (run) => {
      run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
      run.handlers.onTerminalData('Epoch 4/9 ━━━━ 3/12 0:00:01 • 0:00:02 4.1it/s\n')
    }
    manager.addToQueue(buildJobSpec(), undefined, consent)
    return manager.startQueue()
  }

  it('reconnects to a run that was training when NAM-BOT died, in its original workspace', async () => {
    const crashed = createQueueManager()
    void startColabTraining(crashed)
    await vi.waitFor(() => expect(savedQueue()[0].status).toBe('running'))
    const before = crashed.getQueue()[0]

    // The app is gone without a shutdown; the saved queue still says "running".
    const restarted = createQueueManager()
    const recovered = restarted.getQueue()[0]
    expect(recovered).toMatchObject({ status: 'queued', errorCategory: 'colab_resume_pending', colab: { resumePending: true, waitingForGpu: false } })
    expect(recovered.userMessages.at(-1)).toContain('NAM-BOT closed while this job was training on Colab')
    expect(restarted.getControlState().pauseReason).toBe('restart')
    expect(restarted.getQueue().some((runtime) => ['preparing', 'running', 'stopping', 'finalizing'].includes(runtime.status))).toBe(false)

    const secondService = new FakeColabService()
    setColabService(secondService)
    secondService.onRun = (run) => trainOnColab(secondService, run, { resumed: true })
    await restarted.resumeQueue()
    await vi.waitFor(() => expect(restarted.getQueue()[0].status).toBe('succeeded'))
    await vi.waitFor(() => expect(restarted.isQueueProcessing()).toBe(false))

    const { request } = secondService.runs[0]
    expect(request.jobId).toBe('colab-job')
    expect(request.workspaceDir).toBe(before.workspaceDirectory)
    expect(request.outputRootDir).toBe(before.outputRootDir)
    const finished = restarted.getQueue()[0]
    expect(finished.startedAt).toBe(before.startedAt)
    expect(finished.userMessages).toContain('Reconnected to the training run on Colab.')
    expect(finished.colab?.resumePending).toBeUndefined()
    expect(readFileSync(finished.terminalLogPath ?? '', 'utf-8')).toContain('Epoch 4/9')
  })

  it('says so when the runtime was gone and training had to start over', async () => {
    const crashed = createQueueManager()
    void startColabTraining(crashed)
    await vi.waitFor(() => expect(savedQueue()[0].status).toBe('running'))
    const originalStart = crashed.getQueue()[0].startedAt

    const restarted = createQueueManager()
    const secondService = new FakeColabService()
    setColabService(secondService)
    secondService.onRun = (run) => setTimeout(() => trainOnColab(secondService, run, { resumed: false }), 5)
    await restarted.resumeQueue()
    await vi.waitFor(() => expect(restarted.getQueue()[0].status).toBe('succeeded'))

    const finished = restarted.getQueue()[0]
    expect(finished.userMessages).toContain('Colab had released the earlier runtime, so training started over on a new one.')
    expect(finished.startedAt).not.toBe(originalStart)
    expect(finished.esrHistory).toHaveLength(1)
  })

  it('ends the run on quit when the runtime is released', async () => {
    const released = createQueueManager()
    void startColabTraining(released)
    await vi.waitFor(() => expect(released.getQueue()[0].status).toBe('running'))
    expect(() => released.shutdownSync('app shutdown')).not.toThrow()
    expect(savedQueue()[0]).toMatchObject({ status: 'canceled', stopMode: 'force' })
    expect(savedQueue()[0].userMessages.at(-1)).toContain('the Colab runtime is being released')
    expect(createQueueManager().getQueue()[0].status).toBe('canceled')
  })

  it('keeps the run resumable on quit when the runtime is left running', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: true, releaseOnQuit: false })
    const kept = createQueueManager()
    void startColabTraining(kept)
    await vi.waitFor(() => expect(kept.getQueue()[0].status).toBe('running'))
    kept.shutdownSync('app shutdown')
    expect(savedQueue()[0].userMessages.at(-1)).toContain('Training continues on Colab')
    // The service being disposed afterwards must not rewrite the record.
    service.activeRun?.settle(colabResult('canceled', { message: 'Service disposed.' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(createQueueManager().getQueue()[0]).toMatchObject({ status: 'queued', errorCategory: 'colab_resume_pending' })
  })

  it('ends a run that was still being prepared on quit, even when a training run would be kept', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, trainingLocation: 'colab', enabled: true, releaseOnQuit: false })
    const manager = createQueueManager()
    service.onRun = (run) => service.emitStatus({
      phase: 'preparing', jobId: run.request.jobId, message: 'Installing Neural Amp Modeler on the Colab GPU.',
      runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }
    })
    manager.addToQueue(buildJobSpec(), undefined, consent)
    void manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].status).toBe('preparing'))

    // Nothing trains yet, so the Colab service gives the GPU back whatever "release on quit" says.
    manager.shutdownSync('app shutdown')
    expect(savedQueue()[0]).toMatchObject({ status: 'canceled', stopMode: 'force' })
    expect(savedQueue()[0].userMessages.at(-1)).toContain('the Colab runtime is being released')
    expect(savedQueue()[0].colab?.resumePending).toBeUndefined()
  })

  it('keeps a job that was only waiting for a GPU queued across a quit', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => service.emitStatus({ phase: 'waiting-for-capacity', jobId: run.request.jobId, message: 'Waiting for a Colab GPU', nextRetryAt: '2026-12-10T10:15:00.000Z' })
    manager.addToQueue(buildJobSpec(), undefined, consent)
    void manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].colab?.waitingForGpu).toBe(true))

    manager.shutdownSync('app shutdown')
    service.activeRun?.settle(colabResult('canceled', { message: 'Service disposed.' }))
    await new Promise((resolve) => setTimeout(resolve, 20))

    const [runtime] = createQueueManager().getQueue()
    expect(runtime).toMatchObject({ status: 'queued', errorCategory: null, trainingTarget: 'colab' })
    expect(runtime.colab?.waitingForGpu).toBeFalsy()
  })

  it('never restores a Colab run as stopping or finalizing', () => {
    const base = { pid: null, frozenJob: buildJobSpec(), userMessages: [], trainingTarget: 'colab' }
    writeFileSync(queuePath(), JSON.stringify([
      { ...base, jobId: 'was-stopping', jobName: 'Stopping', status: 'stopping', stopMode: 'graceful' },
      { ...base, jobId: 'was-finalizing', jobName: 'Finalizing', status: 'finalizing' },
      { ...base, jobId: 'was-waiting', jobName: 'Waiting', status: 'queued', errorCategory: 'colab_waiting_for_gpu', colab: { waitingForGpu: true, phase: 'waiting-for-capacity', nextRetryAt: '2026-12-10T10:15:00.000Z' } }
    ]))
    const [stopping, finalizing, waiting] = createQueueManager().getQueue()
    expect(stopping).toMatchObject({ status: 'canceled', errorCategory: 'stopped_by_user' })
    expect(finalizing).toMatchObject({ status: 'failed', errorCategory: 'process_state_lost' })
    expect(waiting).toMatchObject({ status: 'queued', errorCategory: null, trainingTarget: 'colab' })
    expect(waiting.colab?.waitingForGpu).toBeFalsy()
    expect(service.cancelCalls).toEqual(['was-stopping'])
  })
})

describe('reconnecting by itself after a restart', () => {
  const signedIn: ColabAuthState = { status: 'signed-in', account: { email: null, tier: 'pro', signedInAt: '2026-12-10T09:00:00.000Z' } }

  /** A session that died while 'colab-job' trained on Colab, with a local job still waiting behind it. */
  async function crashWhileTraining(withLocalJobBehind: boolean): Promise<JobRuntimeState> {
    const crashed = createQueueManager()
    service.onRun = (run) => {
      run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }, resumed: false })
      run.handlers.onTerminalData('Epoch 4/9 ━━━━ 3/12 0:00:01 • 0:00:02 4.1it/s\n')
    }
    crashed.addToQueue(buildJobSpec(), undefined, consent)
    void crashed.startQueue()
    await vi.waitFor(() => expect(savedQueue()[0].status).toBe('running'))
    if (withLocalJobBehind) {
      const saved = savedQueue()
      const waitingLocal: JobRuntimeState = { jobId: 'local-waiting', jobName: 'Local', status: 'queued', pid: null,
        frozenJob: buildJobSpec({ id: 'local-waiting', trainingTarget: 'local' }), userMessages: [] }
      writeFileSync(queuePath(), JSON.stringify([...saved, waitingLocal]))
    }
    return crashed.getQueue()[0]
  }

  it.each([true, false])('requires approval for a missing runtime after a sign-in change (legacy=%s)', async legacy => {
    service.auth = { status: 'signed-in', account: { email: 'owner@example.test', tier: 'pro', signedInAt: consent } }
    await crashWhileTraining(false)
    const [job] = savedQueue()
    if (legacy) {
      delete job.remoteAccount
      delete job.uploadSignedInAt
      writeFileSync(queuePath(), JSON.stringify([job]))
    }
    setColabSettings({ ...getColabSettings(), trainingLocation: 'local' })
    const next = new FakeColabService()
    next.auth = { status: 'signed-in', account: { email: legacy ? 'other@example.test' : 'owner@example.test', tier: 'pro', signedInAt: 'new' } }
    setColabService(next)
    const restored = createQueueManager()
    await restored.resumeQueue()
    expect(next.runs).toHaveLength(0)
    expect(runNamFullMock).not.toHaveBeenCalled()
    const change = { previous: 'local', location: 'both', signedInAt: 'new' } as const
    expect(() => restored.changeTrainingLocation({ ...change, approvedJobIds: [] })).toThrow('queue changed')
    next.onRun = run => trainOnColab(next, run)
    restored.changeTrainingLocation({ ...change, approvedJobIds: [job.jobId] })
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('succeeded'))
    expect(next.runs[0].request).toMatchObject({ uploadSignedInAt: 'new', resumePending: true })
    expect(runNamFullMock).not.toHaveBeenCalled()
  })

  it.each([true, false])('only dispatches a newly approved upload when unpaused (verified reattachment=%s)', async verified => {
    service.auth = { status: 'signed-in', account: { email: 'owner@example.test', tier: 'pro', signedInAt: consent } }
    await crashWhileTraining(false)
    const next = new FakeColabService()
    next.getResumableJobs = async () => ['colab-job']
    next.auth = { status: 'signed-in', account: { email: 'owner@example.test', tier: 'pro', signedInAt: 'new' } }
    next.onRun = run => {
      if (verified) run.handlers.onStarted({ runtime: { id: 'runtime-1', gpu: 'T4', startedAt: consent }, resumed: true })
      run.settle(colabResult('needs-approval'))
    }
    setColabService(next)
    const restored = createQueueManager()
    expect(await restored.reattachInterruptedColabJobs()).toEqual(['colab-job'])
    await vi.waitFor(() => expect(restored.isQueueProcessing()).toBe(false))
    expect(next.runs[0].request.uploadSignedInAt).toBe(consent)
    expect(savedQueue()[0]).toMatchObject({ status: 'queued', colab: { resumePending: true } })
    expect(savedQueue()[0].uploadSignedInAt).toBeUndefined()
    expect(next.runs).toHaveLength(1)
    expect(restored.getControlState().pauseReason).toBe(verified ? null : 'restart')
    const change = { previous: 'colab', location: 'colab', signedInAt: 'new' } as const
    expect(() => restored.changeTrainingLocation({ ...change, approvedJobIds: [] })).toThrow('queue changed')
    next.onRun = run => trainOnColab(next, run)
    restored.changeTrainingLocation({ ...change, approvedJobIds: ['colab-job'] })
    if (!verified) {
      expect(next.runs).toHaveLength(1)
      await restored.resumeQueue()
    }
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('succeeded'))
    expect(next.runs).toHaveLength(2)
    expect(next.runs[1].request).toMatchObject({ uploadSignedInAt: 'new', reattachOnly: false })
  })

  it('keeps the restart pause if the original runtime disappears during verification', async () => {
    await crashWhileTraining(false)
    const next = new FakeColabService()
    next.getResumableJobs = async () => ['colab-job']
    next.onRun = run => {
      next.emitStatus({ jobId: run.request.jobId, phase: 'starting-runtime' })
      run.settle(colabResult('needs-resume'))
    }
    setColabService(next)
    const restored = createQueueManager()
    await restored.reattachInterruptedColabJobs()
    await vi.waitFor(() => expect(restored.isQueueProcessing()).toBe(false))
    expect(next.runs).toHaveLength(1)
    expect(next.runs[0].request.reattachOnly).toBe(true)
    expect(restored.getControlState().pauseReason).toBe('restart')
    expect(savedQueue()[0]).toMatchObject({ status: 'queued', uploadSignedInAt: consent, colab: { resumePending: true } })
    next.onRun = run => trainOnColab(next, run)
    await restored.resumeQueue()
    await vi.waitFor(() => expect(restored.getQueue()[0].status).toBe('succeeded'))
    expect(next.runs[1].request.reattachOnly).toBe(false)
  })

  it('reconnects to a run that is still alive on Colab without Resume Queue, and starts nothing else', async () => {
    const before = await crashWhileTraining(true)
    const restarted = createQueueManager()
    restarted.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    const nextService = new FakeColabService()
    nextService.getResumableJobs = async () => ['colab-job', 'a-job-the-queue-does-not-have']
    nextService.onRun = (run) => setTimeout(() => trainOnColab(nextService, run, { resumed: true }), 5)
    setColabService(nextService)
    expect(restarted.getControlState().pauseReason).toBe('restart')

    restarted.watchForColabReattach()
    await vi.waitFor(() => expect(restarted.getQueue()[0].status).toBe('succeeded'))
    await vi.waitFor(() => expect(restarted.isQueueProcessing()).toBe(false))

    expect(nextService.runs).toHaveLength(1)
    expect(nextService.runs[0].request).toMatchObject({ jobId: 'colab-job', workspaceDir: before.workspaceDirectory, outputRootDir: before.outputRootDir })
    const [reattached, local] = restarted.getQueue()
    expect(reattached.startedAt).toBe(before.startedAt)
    expect(reattached.userMessages).toEqual(expect.arrayContaining([
      'This run is still training on Colab. NAM-BOT is reconnecting to it.',
      'Reconnected to the training run on Colab.'
    ]))
    expect(reattached.colab?.resumePending).toBeUndefined()
    // The waiting local job still needs Resume Queue: reconnecting started nothing new.
    expect(local.status).toBe('queued')
    expect(runNamFullMock).not.toHaveBeenCalled()
    expect(restarted.getControlState().pauseReason).toBe('restart')
  })

  it('lifts the restart pause once the reconnected run was the only waiting job', async () => {
    await crashWhileTraining(false)
    const restarted = createQueueManager()
    const nextService = new FakeColabService()
    nextService.getResumableJobs = async () => ['colab-job']
    nextService.onRun = (run) => trainOnColab(nextService, run, { resumed: true })
    setColabService(nextService)

    expect(await restarted.reattachInterruptedColabJobs()).toEqual(['colab-job'])
    await vi.waitFor(() => expect(restarted.getQueue()[0].status).toBe('succeeded'))

    expect(restarted.getControlState().pauseReason).toBeNull()
  })

  it('leaves a run Colab no longer has waiting for Resume Queue, so nothing starts over unprompted', async () => {
    await crashWhileTraining(false)
    const restarted = createQueueManager()
    const nextService = new FakeColabService()
    nextService.getResumableJobs = async () => []
    setColabService(nextService)

    restarted.watchForColabReattach()
    expect(await restarted.reattachInterruptedColabJobs()).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(nextService.runs).toHaveLength(0)
    expect(restarted.getQueue()[0]).toMatchObject({ status: 'queued', errorCategory: 'colab_resume_pending', colab: { resumePending: true } })
    expect(restarted.getControlState().pauseReason).toBe('restart')
    expect(restarted.isQueueProcessing()).toBe(false)
  })

  it('does not reconnect by itself when asking Colab which runs are alive fails', async () => {
    await crashWhileTraining(false)
    const restarted = createQueueManager()
    const nextService = new FakeColabService()
    setColabService(nextService)
    nextService.getResumableJobs = async () => { throw new Error('Colab is unreachable') }
    expect(await restarted.reattachInterruptedColabJobs()).toEqual([])
    expect(nextService.runs).toHaveLength(0)
    expect(restarted.getQueue()[0]).toMatchObject({ status: 'queued', errorCategory: 'colab_resume_pending' })
  })

  it('reconnects when the service only finds the run later, after Colab could not be reached at startup', async () => {
    const before = await crashWhileTraining(false)
    const restarted = createQueueManager()
    const nextService = new FakeColabService()
    let resumable: string[] = []
    nextService.getResumableJobs = async () => resumable
    nextService.onRun = (run) => trainOnColab(nextService, run, { resumed: true })
    setColabService(nextService)

    restarted.watchForColabReattach()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(nextService.runs).toHaveLength(0)
    expect(restarted.getQueue()[0]).toMatchObject({ status: 'queued', errorCategory: 'colab_resume_pending' })

    // The connection is back: the service found its runtime and holds the run for this job.
    resumable = ['colab-job']
    nextService.emitStatus({ phase: 'keeping-warm', jobId: 'colab-job', message: 'A training from before NAM-BOT closed is still running on Colab; waiting for its job to reconnect.' })
    await vi.waitFor(() => expect(restarted.getQueue()[0].status).toBe('succeeded'))

    expect(nextService.runs).toHaveLength(1)
    expect(nextService.runs[0].request.workspaceDir).toBe(before.workspaceDirectory)
    expect(restarted.getQueue()[0].userMessages.filter((message) => message.startsWith('This run is still training on Colab'))).toHaveLength(1)
  })

  it('waits for the Colab service and the Google sign-in to come back before it reconnects', async () => {
    await crashWhileTraining(false)
    setColabService(null)
    const restarted = createQueueManager()
    const nextService = new FakeColabService()
    nextService.auth = { status: 'signed-out' }
    nextService.getResumableJobs = async () => ['colab-job']
    nextService.onRun = (run) => trainOnColab(nextService, run, { resumed: true })

    restarted.watchForColabReattach(5)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(nextService.runs).toHaveLength(0)
    // The app wiring creates the service a moment after the queue loads; the sign-in is restored after that.
    setColabService(nextService)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(nextService.runs).toHaveLength(0)
    nextService.emitAuth(signedIn)

    await vi.waitFor(() => expect(restarted.getQueue()[0].status).toBe('succeeded'))
    expect(nextService.runs).toHaveLength(1)
  })
})
