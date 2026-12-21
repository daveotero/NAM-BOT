import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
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

import { resetColabRegistry, setColabService, setColabSettings } from '../persistence/colab-service-registry'
import { defaultSettings } from '../types'
import {
  DEFAULT_COLAB_SETTINGS,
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

function writeNamModel(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ version: '0.0.0', architecture: 'WaveNet', config: {}, weights: [], metadata: {} }), 'utf-8')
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
  setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true })
})

afterEach(() => {
  resetColabRegistry()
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
    manager.addToQueue(job)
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
    manager.addToQueue(job)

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
    expect(normalizeJobSpec(legacyJob).trainingTarget).toBe('local')
    expect(normalizeJobSpec({ ...legacyJob, trainingTarget: 'somewhere-else' }).trainingTarget).toBe('local')
    expect(normalizeJobSpec({ ...legacyJob, trainingTarget: 'colab' }).trainingTarget).toBe('colab')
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
    manager.addToQueue(buildJobSpec({ trainingOverrides: { latencyMode: 'auto', latencySamples: 0 } }))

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
    await expect(manager.validateJobCanTrain(buildJobSpec())).resolves.toBeUndefined()
    service.auth = { status: 'signed-out' }
    await expect(manager.validateJobCanTrain(buildJobSpec())).rejects.toThrow('Sign in to Google')
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: false })
    await expect(manager.validateJobCanTrain(buildJobSpec())).rejects.toThrow('turned off')
    setColabService(null)
    await expect(manager.validateJobCanTrain(buildJobSpec())).rejects.toThrow('not available')
    // The local A2 version gate still applies to local jobs only.
    manager.setKnownNamVersion(defaultSettings, '0.12.0')
    await expect(manager.validateJobCanTrain(buildJobSpec({ trainingTarget: 'local' }))).rejects.toThrow('0.13.0')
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
    manager.addManyToQueue([buildJobSpec({ id: 'colab-first' }), buildJobSpec({ id: 'local-second', trainingTarget: 'local' })])
    const colabStatuses: string[] = []
    manager.on('jobUpdated', (runtime: JobRuntimeState) => { if (runtime.jobId === 'colab-first') colabStatuses.push(runtime.status) })

    const running = manager.startQueue()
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
    manager.addManyToQueue([buildJobSpec({ id: 'first' }), buildJobSpec({ id: 'second' })])

    const running = manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].colab?.waitingForGpu).toBe(true))
    const workspace = manager.getQueue()[0].workspaceDirectory ?? ''
    expect(existsSync(workspace)).toBe(true)
    expect(manager.unqueueJob('first')).toMatchObject({ id: 'first', trainingTarget: 'colab' })
    await running

    expect(service.cancelCalls).toEqual(['first'])
    expect(existsSync(workspace)).toBe(false)
    expect(manager.getQueue().map((runtime) => [runtime.jobId, runtime.status])).toEqual([['second', 'succeeded']])
  })

  it('unqueues a pending local version check and a Colab GPU request together', async () => {
    const manager = createQueueManager()
    let finishProbe: (version: string) => void = () => undefined
    detectNamVersionMock.mockImplementation(() => new Promise<string>((resolve) => { finishProbe = resolve }))
    service.onRun = (run: FakeRun): void => {
      service.emitStatus({ phase: 'waiting-for-capacity', jobId: run.request.jobId, message: 'Waiting for a Colab GPU' })
    }
    manager.addManyToQueue([buildJobSpec({ id: 'local', trainingTarget: 'local' }), buildJobSpec()])

    const running = manager.startQueue()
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
  it('trains the job locally when Colab gives no GPU in time, and the record says so', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, maxQueueWaitMinutes: 30, fallbackToLocal: true })
    const manager = createQueueManager()
    manager.setKnownNamVersion(defaultSettings, '0.13.0')
    trainLocally()
    service.onRun = (run) => run.settle(colabResult('fallback-to-local', { message: 'Colab did not provide a GPU within 30 minutes', gpu: null }))
    const job = buildJobSpec()
    manager.addToQueue(job)

    await manager.startQueue()

    const [runtime] = manager.getQueue()
    expect(runNamFullMock).toHaveBeenCalledTimes(1)
    expect(runNamFullMock.mock.calls[0][1].outputRootDir).toBe(job.outputRootDir)
    expect(runtime.status).toBe('succeeded')
    expect(runtime.trainingTarget).toBe('local')
    expect(runtime.frozenJob.trainingTarget).toBe('colab')
    expect(runtime.colab?.fallback?.reason).toBe('Colab did not provide a GPU within 30 minutes.')
    expect(runtime.userMessages).toContain('Colab did not provide a GPU within 30 minutes. This job will train on this computer instead.')
    expect(runtime.publishedModelPath).toBe(join(job.outputRootDir, 'Colab Capture.nam'))
    expect(savedQueue()[0]).toMatchObject({ trainingTarget: 'local', colab: { fallback: { reason: 'Colab did not provide a GPU within 30 minutes.' } } })
    expect(manager.isQueueProcessing()).toBe(false)
  })

  it('fails honestly when the fallback is due but this computer cannot train', async () => {
    const manager = createQueueManager()
    service.onRun = (run) => run.settle(colabResult('fallback-to-local', { message: 'Colab did not provide a GPU within 30 minutes.', gpu: null }))
    manager.addToQueue(buildJobSpec())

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
    manager.addManyToQueue([buildJobSpec({ id: 'first' }), buildJobSpec({ id: 'second' })])

    await manager.startQueue()

    const [first, second] = manager.getQueue()
    expect(first).toMatchObject({ status: 'failed', errorCategory: 'colab_failed', colab: { guidance: { code: 'reauth-required' } } })
    expect(first.userMessages.at(-1)).toBe('Colab training failed: Google asked NAM-BOT to sign in again. Sign in again: Open Settings and sign in to Google.')
    expect(second.status).toBe('succeeded')
  })

  it('does not leave a Colab job waiting when Colab training is switched off or missing', async () => {
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: false })
    const manager = createQueueManager()
    manager.addToQueue(buildJobSpec())
    await manager.startQueue()
    expect(manager.getQueue()[0]).toMatchObject({ status: 'failed', errorCategory: 'colab_unavailable' })
    expect(manager.getQueue()[0].userMessages.at(-1)).toContain('turned off')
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
    manager.addToQueue(buildJobSpec())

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
    manager.addToQueue(buildJobSpec())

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
    manager.addToQueue(buildJobSpec())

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
    manager.addToQueue(job)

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
    manager.addManyToQueue([buildJobSpec({ id: 'one', name: 'One' }), buildJobSpec({ id: 'two', name: 'Two' }), buildJobSpec({ id: 'three', name: 'Three' })])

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
    ])

    const running = manager.startQueue()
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
    manager.addToQueue(buildJobSpec())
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
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, releaseOnQuit: false })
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
    setColabSettings({ ...DEFAULT_COLAB_SETTINGS, enabled: true, releaseOnQuit: false })
    const manager = createQueueManager()
    service.onRun = (run) => service.emitStatus({
      phase: 'preparing', jobId: run.request.jobId, message: 'Installing Neural Amp Modeler on the Colab GPU.',
      runtime: { id: 'runtime-1', gpu: 'T4', startedAt: new Date().toISOString() }
    })
    manager.addToQueue(buildJobSpec())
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
    manager.addToQueue(buildJobSpec())
    void manager.startQueue()
    await vi.waitFor(() => expect(manager.getQueue()[0].colab?.waitingForGpu).toBe(true))

    manager.shutdownSync('app shutdown')
    service.activeRun?.settle(colabResult('canceled', { message: 'Service disposed.' }))
    await new Promise((resolve) => setTimeout(resolve, 20))

    const [runtime] = createQueueManager().getQueue()
    expect(runtime).toMatchObject({ status: 'queued', errorCategory: null, colab: { waitingForGpu: false, nextRetryAt: null } })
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
    expect(waiting).toMatchObject({ status: 'queued', errorCategory: null, colab: { waitingForGpu: false, phase: null } })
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
    crashed.addToQueue(buildJobSpec())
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
