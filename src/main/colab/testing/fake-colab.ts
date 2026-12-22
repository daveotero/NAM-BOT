// A fake Colab for the session engine's tests: an in-memory API and runtime (files, kernels,
// a trainer that advances with a fake clock) with switches for every way Colab misbehaves.
// Test support only; nothing in the app imports this.
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { ColabApiError, ColabOperation, ColabRuntime, ColabRuntimeSpec, ColabRuntimeSpecKey } from '../colab-api'
import { CanceledError, Clock, ColabApi, HoldEventKind, RuntimeTransport, sleep, TransportFactory } from '../engine-types'
import { ContentsEntry, ExecuteResult, KernelConnectionLostError } from '../jupyter-transport'
import { NetworkTimeoutError } from '../network'
import { CellInfo, LATENCY_PREFIX, parseCellMarker } from '../remote-cells'

interface Timer {
  id: number
  due: number
  callback: () => void
}

export class FakeClock implements Clock {
  private time: number
  private timers: Timer[] = []
  private nextId = 1

  constructor(start = Date.parse('2026-12-10T08:00:00Z')) {
    this.time = start
  }

  now(): number {
    return this.time
  }

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId
    this.nextId += 1
    this.timers.push({ id, due: this.time + Math.max(0, ms), callback })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }

  pendingTimers(): number {
    return this.timers.length
  }

  /** Lets every promise chain that is ready to run finish. */
  async flush(): Promise<void> {
    for (let round = 0; round < 4; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  /** Moves time forward, firing timers in order and letting the code under test react to each. */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms
    await this.flush()
    for (;;) {
      const next = this.timers.filter((timer) => timer.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0]
      if (!next) {
        break
      }
      this.timers = this.timers.filter((timer) => timer.id !== next.id)
      this.time = Math.max(this.time, next.due)
      next.callback()
      await this.flush()
    }
    this.time = target
    await this.flush()
  }

  /** Advances until the promise settles (or the time budget runs out) and returns its value. */
  async runUntil<T>(promise: Promise<T>, maxMs = 6 * 60 * 60_000, stepMs = 1_000): Promise<T> {
    let settled = false
    promise.then(() => { settled = true }, () => { settled = true })
    const deadline = this.time + maxMs
    await this.flush()
    while (!settled && this.time < deadline) {
      await this.advance(stepMs)
    }
    if (!settled) {
      throw new Error('The promise did not settle within the simulated time budget')
    }
    return await promise
  }
}

interface FakeTrainer {
  info: Extract<CellInfo, { kind: 'training' }>
  startedAt: number
  startEpoch: number
  epoch: number
  runFolder: string
  done: boolean
  finishCell: (result: ExecuteResult) => void
}

interface FakeRuntime {
  name: string
  spec: ColabRuntimeSpecKey
  alive: boolean
  createdAt: number
  files: Map<string, Buffer>
  kernels: Map<string, { busy: boolean }>
  trainer: FakeTrainer | null
  installs: string[]
}

interface Hold {
  runtime: FakeRuntime
  signal: AbortSignal
  onEvent?: (message: string, kind?: HoldEventKind) => void
  connected: boolean
}

export interface Refusal {
  message: string
  status: number
  reason?: string | null
  /** Only refuse this accelerator (e.g. 'L4'); omit for every GPU. */
  accelerator?: string
  /** How many creations to refuse; Infinity until cleared. */
  times: number
}

function gpuSpec(accelerator: string, shape: ColabRuntimeSpecKey['shape'] = 'SHAPE_STANDARD', eligible = true): ColabRuntimeSpec {
  return { key: { variant: 'VARIANT_GPU', accelerator, shape }, eligible }
}

export const QUOTA_REFUSAL: Omit<Refusal, 'times'> = { message: 'Colab could not create the runtime: CreateAssignment: assign quota exhausted (NO_RUNTIMES)', status: 9, reason: 'NO_RUNTIMES' }
export const CAPACITY_REFUSAL: Omit<Refusal, 'times'> = { message: 'Colab could not create the runtime: generic::resource_exhausted: no capacity (NO_RUNTIMES)', status: 8, reason: 'NO_RUNTIMES' }

export class FakeColab {
  tier = 'SUBSCRIPTION_TIER_FREE'
  specs: ColabRuntimeSpec[] = [gpuSpec('T4')]
  offline = false
  /**
   * The runtime accepts requests but never answers them (a stalled connection). Each request
   * then fails the way the real transport's time limits make it fail, after stallTimeouts.
   */
  stalled = false
  stallTimeouts = { control: 15_000, other: 60_000 }
  /**
   * What real Colab did on 2026-12-10: requests to a runtime that is gone do not fail at
   * once, they hang until their time limit, while the API already answers "not found".
   */
  deadRuntimesHang = false
  /** The next N checkpoint downloads find the file replaced since the listing (HTTP 404). */
  vanishingCheckpointDownloads = 0
  /**
   * The next N kernel starts answer HTTP 503, as a freshly assigned runtime did on real Colab
   * (2026-12-12) for about 8 seconds after its `api` endpoint was already up.
   */
  kernelStartFailures = 0
  kernelProbeFailures = 0
  ignoreKernelDelete = false
  beforeTrainingOpen?: () => Promise<void>
  refusals: Refusal[] = []
  /** Simulated time a creation takes (lets a test cancel in the middle of it). */
  createDelayMs = 0
  readonly operations = new Map<string, ColabOperation>()
  /** The next N API calls answer HTTP 401. */
  unauthorizedCalls = 0
  epochMs = 8_000
  totalEpochs = 10
  exitCode = 0
  /** A run started with a resume checkpoint exits with this code at once (null = works). */
  resumeExitCode: number | null = null
  ignoreInterrupt = false
  latency: Record<string, unknown> = { ok: true, recommendedLatency: 12, inputVersion: '3.0.0', strongInputMatch: true, warnings: null, delays: [12], errorMessage: null }

  /** Set by the harness to the auth manager's token getter. */
  getAccessToken: (() => Promise<string>) | null = null

  readonly runtimes = new Map<string, FakeRuntime>()
  readonly createRequests: Array<{ at: number; accelerator: string; name: string; created: boolean }> = []
  readonly deleted: string[] = []
  readonly cells: CellInfo[] = []
  readonly uploads: string[] = []
  apiCalls = 0
  private readonly holds: Hold[] = []
  private kernelCounter = 0
  private runCounter = 0

  constructor(readonly clock: FakeClock) {}

  paidAccount(): void {
    this.tier = 'SUBSCRIPTION_TIER_PRO'
    this.specs = [gpuSpec('T4'), gpuSpec('T4', 'SHAPE_HIGHMEM'), gpuSpec('L4'), gpuSpec('A100')]
  }

  refuse(refusal: Omit<Refusal, 'times'>, times = Number.POSITIVE_INFINITY, accelerator?: string): void {
    this.refusals.push({ ...refusal, times, ...(accelerator ? { accelerator } : {}) })
  }

  aliveRuntimes(): FakeRuntime[] {
    return [...this.runtimes.values()].filter((runtime) => runtime.alive)
  }

  createdCount(): number {
    return this.createRequests.filter((request) => request.created).length
  }

  /** Colab takes the runtime back: it vanishes from the API and its proxy stops answering. */
  reclaim(name?: string): void {
    for (const runtime of this.runtimes.values()) {
      if (runtime.alive && (name === undefined || runtime.name === name)) {
        runtime.alive = false
        this.closeHolds(runtime, false)
      }
    }
  }

  /** Simulates a runtime the user (or another app) created under the same account. */
  addForeignRuntime(name: string): void {
    this.runtimes.set(name, this.newRuntime(name, { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }))
  }

  /** Drops every held websocket; the transport re-attaches 5 seconds later, as the real one does. */
  dropHeldSockets(): void {
    for (const runtime of this.runtimes.values()) {
      this.closeHolds(runtime, true)
    }
  }

  heldSocketCount(): number {
    return this.holds.filter((hold) => hold.connected && !hold.signal.aborted).length
  }

  killKernels(): void {
    for (const runtime of this.runtimes.values()) {
      runtime.kernels.clear()
      if (runtime.trainer) runtime.trainer.done = true
    }
  }

  file(runtimeName: string, path: string): string | null {
    const runtime = this.runtimes.get(runtimeName)
    if (!runtime) return null
    this.tick(runtime)
    return runtime.files.get(path)?.toString('utf8') ?? null
  }

  private newRuntime(name: string, spec: ColabRuntimeSpecKey): FakeRuntime {
    return { name, spec, alive: true, createdAt: this.clock.now(), files: new Map<string, Buffer>(), kernels: new Map<string, { busy: boolean }>(), trainer: null, installs: [] }
  }

  private closeHolds(runtime: FakeRuntime, reconnect: boolean): void {
    for (const hold of this.holds) {
      if (hold.runtime !== runtime || hold.signal.aborted || !hold.connected) continue
      hold.connected = false
      hold.onEvent?.('keepalive websocket closed (code 1006)', 'closed')
      if (reconnect) this.scheduleReconnect(hold)
    }
  }

  private scheduleReconnect(hold: Hold): void {
    this.clock.setTimeout(() => {
      if (hold.signal.aborted) return
      if (this.offline || !hold.runtime.alive) {
        hold.onEvent?.('keepalive websocket failed: fetch failed', 'failed')
        if (hold.runtime.alive) this.scheduleReconnect(hold)
        return
      }
      hold.connected = true
      hold.onEvent?.('keepalive websocket connected', 'connected')
    }, 5_000)
  }

  private async apiGuard(): Promise<void> {
    this.apiCalls += 1
    if (this.offline) {
      throw new TypeError('fetch failed')
    }
    // Like the real client: every call first gets a (possibly refreshed) access token.
    await this.getAccessToken?.()
    if (this.unauthorizedCalls > 0) {
      this.unauthorizedCalls -= 1
      throw new ColabApiError('Colab API failed: Request had invalid authentication credentials [UNAUTHENTICATED]', 401, null)
    }
  }

  private toApiRuntime(runtime: FakeRuntime): ColabRuntime {
    return {
      name: runtime.name,
      runtimeSpec: runtime.spec,
      connectionInfo: { url: `https://fake-proxy/${runtime.name}`, token: 'proxy-token', expireTime: new Date(this.clock.now() + 3_600_000).toISOString() },
      version: 'fake'
    }
  }

  readonly api: ColabApi = {
    getSubscriptionTier: async (): Promise<string> => {
      await this.apiGuard()
      return this.tier
    },
    listRuntimeSpecs: async (): Promise<ColabRuntimeSpec[]> => {
      await this.apiGuard()
      return this.specs
    },
    listRuntimes: async (): Promise<ColabRuntime[]> => {
      await this.apiGuard()
      return this.aliveRuntimes().map((runtime) => this.toApiRuntime(runtime))
    },
    getRuntime: async (name: string): Promise<ColabRuntime> => {
      await this.apiGuard()
      const runtime = this.runtimes.get(name)
      if (!runtime || !runtime.alive) {
        throw new ColabApiError(`Colab API GET v1beta/${name} failed: Requested entity was not found [NOT_FOUND]`, 404, null)
      }
      return this.toApiRuntime(runtime)
    },
    getOperation: async (name: string): Promise<ColabOperation> => {
      await this.apiGuard()
      const operation = this.operations.get(name)
      if (!operation) throw new ColabApiError('Unknown operation', 404, null)
      return operation
    },
    deleteRuntime: async (name: string): Promise<void> => {
      await this.apiGuard()
      this.deleted.push(name)
      const runtime = this.runtimes.get(name)
      if (runtime) {
        runtime.alive = false
        this.closeHolds(runtime, false)
      }
    },
    createRuntimeAndWait: async (spec, options): Promise<ColabRuntime> => {
      await this.apiGuard()
      options?.beforeSubmit?.()
      const name = `runtimes/${options?.runtimeId ?? `fake-${this.runtimes.size + 1}`}`
      const request = { at: this.clock.now(), accelerator: spec.accelerator, name, created: false }
      this.createRequests.push(request)
      if (options?.signal?.aborted) {
        throw new CanceledError()
      }
      const refusal = this.refusals.find((entry) => entry.times > 0 && (!entry.accelerator || entry.accelerator === spec.accelerator))
      if (refusal) {
        refusal.times -= 1
        throw new ColabApiError(refusal.message, refusal.status, refusal.reason ?? null)
      }
      const allocate = (): ColabRuntime => {
        const runtime = this.newRuntime(name, spec)
        this.runtimes.set(name, runtime)
        request.created = true
        return this.toApiRuntime(runtime)
      }
      if (!this.createDelayMs) return allocate()
      // Canceling the client's poll does not cancel the server's operation.
      const operation: ColabOperation = { name: `operations/${options?.runtimeId}`, done: false, response: null, error: null }
      this.operations.set(operation.name, operation)
      options?.onOperation?.(operation)
      this.clock.setTimeout(() => {
        allocate()
        operation.done = true
        operation.response = { name }
      }, this.createDelayMs)
      await sleep(this.clock, this.createDelayMs, options?.signal)
      return this.api.getRuntime(name)
    }
  }

  readonly createTransport: TransportFactory = (apiRuntime) => {
    const runtime = this.runtimes.get(apiRuntime.name)
    if (!runtime) {
      throw new Error(`Unknown fake runtime ${apiRuntime.name}`)
    }
    return this.transportFor(runtime)
  }

  private strip(path: string): string {
    return path.replace(/^\/+/, '')
  }

  /** Brings the simulated trainer up to the fake clock's time. */
  private tick(runtime: FakeRuntime): void {
    const trainer = runtime.trainer
    if (!trainer || trainer.done || !runtime.alive) {
      return
    }
    const workspace = this.strip(trainer.info.workspaceDir)
    const logPath = this.strip(trainer.info.logPath)
    const append = (path: string, text: string): void => {
      runtime.files.set(path, Buffer.concat([runtime.files.get(path) ?? Buffer.alloc(0), Buffer.from(text, 'utf8')]))
    }
    const finish = (code: number): void => {
      runtime.files.set(this.strip(trainer.info.exitCodePath), Buffer.from(String(code)))
      trainer.done = true
      for (const kernel of runtime.kernels.values()) kernel.busy = false
      trainer.finishCell({ status: 'ok', ename: null, evalue: null, traceback: [] })
    }
    if (!runtime.files.has(logPath)) {
      append(logPath, trainer.startEpoch > 0 ? `Restoring states from the checkpoint at epoch ${trainer.startEpoch}\n` : 'Starting training\n')
      if (trainer.info.resumeCheckpoint !== null && this.resumeExitCode !== null) {
        append(logPath, 'RuntimeError: could not restore checkpoint\n')
        finish(this.resumeExitCode)
        return
      }
      runtime.files.set(`${workspace}/training-controls/ready.json`, Buffer.from('{"ready": true}'))
    }
    const due = Math.min(this.totalEpochs, trainer.startEpoch + Math.floor((this.clock.now() - trainer.startedAt) / this.epochMs))
    const checkpoints = `${workspace}/outputs/${trainer.runFolder}/lightning_logs/version_0/checkpoints`
    while (trainer.epoch < due) {
      trainer.epoch += 1
      const epoch = trainer.epoch
      append(logPath, `Epoch ${epoch}/${this.totalEpochs}: 100%|███| ESR=${(1 / epoch).toFixed(4)}\n`)
      append(`${workspace}/esr-history.jsonl`, `${JSON.stringify({ epoch, step: epoch * 10, models: [{ submodelIndex: null, submodelName: null, esr: 1 / epoch }] })}\n`)
      runtime.files.set(`${workspace}/training-controls/convergence.json`, Buffer.from(JSON.stringify({ epoch })))
      for (const path of [...runtime.files.keys()]) {
        if (path.startsWith(`${checkpoints}/checkpoint_epoch_`)) runtime.files.delete(path)
      }
      runtime.files.set(`${checkpoints}/checkpoint_epoch_epoch=${String(epoch - 1).padStart(4, '0')}.ckpt`, Buffer.from(`ckpt-${epoch}`))
      if (epoch === 1) {
        runtime.files.set(`${workspace}/outputs/${trainer.runFolder}/0000_10_1.000e-3_1.000e-6.ckpt`, Buffer.from('validated'))
      }
    }
    const requestPath = `${workspace}/training-controls/request.json`
    const request = runtime.files.get(requestPath)
    if (request) {
      runtime.files.delete(requestPath)
      const parsed: unknown = JSON.parse(request.toString('utf8'))
      const id = typeof parsed === 'object' && parsed !== null && 'id' in parsed ? String(parsed.id) : 'unknown'
      runtime.files.set(`${workspace}/training-controls/${id}/model.nam`, Buffer.from('{"exported": true}'))
      runtime.files.set(`${workspace}/training-controls/${id}.json`, Buffer.from(JSON.stringify({ ok: true, epoch: Math.max(1, trainer.epoch) })))
    }
    if (trainer.epoch >= this.totalEpochs) {
      runtime.files.set(`${workspace}/outputs/${trainer.runFolder}/model.nam`, Buffer.from('{"model": "nam"}'))
      runtime.files.set(`${workspace}/outputs/${trainer.runFolder}/config_model.json`, Buffer.from('{}'))
      runtime.files.set(`${workspace}/final-report-evidence.json`, Buffer.from('{"metrics": []}'))
      append(logPath, 'Exported model\n')
      finish(this.exitCode)
    }
  }

  private runCell(runtime: FakeRuntime, kernelId: string, info: CellInfo | null, onOutput?: (text: string, stream: string) => void): Promise<ExecuteResult> {
    const ok: ExecuteResult = { status: 'ok', ename: null, evalue: null, traceback: [] }
    if (!info) {
      return Promise.resolve(ok)
    }
    this.cells.push(info)
    switch (info.kind) {
      case 'install':
        runtime.installs.push(info.packageSpec)
        return Promise.resolve(ok)
      case 'latency':
        onOutput?.(`${LATENCY_PREFIX}${JSON.stringify(this.latency)}\n`, 'stdout')
        return Promise.resolve(ok)
      case 'reset-job':
      case 'remove-job': {
        const root = `${this.strip(info.workspaceDir)}/`
        for (const path of [...runtime.files.keys()]) {
          if (!path.startsWith(root)) continue
          const relative = path.slice(root.length)
          const keep = info.kind === 'reset-job' && (relative.startsWith('data/') || (!info.wipeOutputs && relative.startsWith('outputs/')))
          if (!keep) runtime.files.delete(path)
        }
        return Promise.resolve(ok)
      }
      case 'training': {
        const startEpoch = info.resumeCheckpoint ? Number.parseInt(/epoch=(\d+)\.ckpt$/.exec(info.resumeCheckpoint)?.[1] ?? '-1', 10) + 1 : 0
        this.runCounter += 1
        const kernel = runtime.kernels.get(kernelId)
        if (kernel) kernel.busy = true
        return new Promise<ExecuteResult>((resolve) => {
          runtime.trainer = {
            info,
            startedAt: this.clock.now(),
            startEpoch,
            epoch: startEpoch,
            runFolder: `2026-12-10-08-00-${String(this.runCounter).padStart(2, '0')}`,
            done: false,
            finishCell: resolve
          }
        })
      }
    }
  }

  private transportFor(runtime: FakeRuntime): RuntimeTransport {
    const dead = (what: string): Error => new Error(`${what} failed with HTTP 404`)
    const guard = (what: string): void => {
      if (this.offline) throw new TypeError('fetch failed')
      if (!runtime.alive) throw dead(what)
      this.tick(runtime)
    }
    const entryFor = (path: string): ContentsEntry | null => {
      const file = runtime.files.get(path)
      const name = path.split('/').pop() ?? path
      if (file) return { name, path, type: 'file', size: file.length }
      const prefix = `${path}/`
      return [...runtime.files.keys()].some((key) => key.startsWith(prefix)) ? { name, path, type: 'directory', size: null } : null
    }
    // Kernel state, interrupt and delete are the short "control" requests; everything else may take longer.
    const stall = async (what: string, kind: 'control' | 'other'): Promise<void> => {
      if (!this.stalled && !(this.deadRuntimesHang && !runtime.alive)) return
      const timeoutMs = this.stallTimeouts[kind]
      await sleep(this.clock, timeoutMs)
      throw new NetworkTimeoutError(what, timeoutMs)
    }
    const stalling = <A extends unknown[], R>(what: string, kind: 'control' | 'other', call: (...args: A) => Promise<R>): ((...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        await stall(what, kind)
        return await call(...args)
      }
    const transport: RuntimeTransport = {
      waitForServer: async (): Promise<void> => guard('Jupyter'),
      makeDirectories: async (): Promise<void> => guard('mkdir'),
      uploadText: async (remotePath, text): Promise<void> => {
        guard(`Uploading ${remotePath}`)
        runtime.files.set(remotePath, Buffer.from(text, 'utf8'))
        this.uploads.push(remotePath)
      },
      uploadFile: async (localPath, remotePath, onProgress, signal): Promise<void> => {
        signal?.throwIfAborted()
        guard(`Uploading ${remotePath}`)
        const bytes = readFileSync(localPath)
        runtime.files.set(remotePath, bytes)
        this.uploads.push(remotePath)
        onProgress?.(bytes.length, bytes.length)
      },
      stat: async (remotePath): Promise<ContentsEntry | null> => {
        if (this.offline) throw new TypeError('fetch failed')
        if (!runtime.alive) return null
        this.tick(runtime)
        return entryFor(remotePath)
      },
      listDirectory: async (remotePath): Promise<ContentsEntry[]> => {
        guard(`Listing ${remotePath}`)
        const prefix = `${remotePath}/`
        const names = new Set<string>()
        for (const key of runtime.files.keys()) {
          if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('/')[0])
        }
        if (names.size === 0 && !entryFor(remotePath)) throw dead(`Listing ${remotePath}`)
        return [...names].sort().flatMap((name): ContentsEntry[] => {
          const entry = entryFor(`${prefix}${name}`)
          return entry ? [entry] : []
        })
      },
      downloadFile: async (remotePath, localPath): Promise<number> => {
        guard(`Downloading ${remotePath}`)
        if (this.vanishingCheckpointDownloads > 0 && remotePath.includes('/checkpoint_epoch_')) {
          // The trainer saved the next epoch's checkpoint between the listing and this download.
          this.vanishingCheckpointDownloads -= 1
          runtime.files.delete(remotePath)
        }
        const file = runtime.files.get(remotePath)
        if (!file) throw dead(`Downloading ${remotePath}`)
        mkdirSync(dirname(localPath), { recursive: true })
        writeFileSync(localPath, file)
        return file.length
      },
      readFrom: async (remotePath, offset): Promise<Buffer | null> => {
        if (this.offline) throw new TypeError('fetch failed')
        // The real proxy answers 404 for a runtime that is gone, which reads as "no such file".
        if (!runtime.alive) return null
        this.tick(runtime)
        const file = runtime.files.get(remotePath)
        return file ? file.subarray(Math.min(offset, file.length)) : null
      },
      createKernel: async (): Promise<string> => {
        guard('Starting a Jupyter kernel')
        if (this.kernelStartFailures > 0) {
          this.kernelStartFailures -= 1
          throw new Error('Starting a Jupyter kernel failed with HTTP 503: upstream connect error or disconnect/reset before headers. reset reason: remote connection failure')
        }
        this.kernelCounter += 1
        const id = `kernel-${this.kernelCounter}`
        runtime.kernels.set(id, { busy: false })
        return id
      },
      getKernelState: async (kernelId): Promise<string | null> => {
        if (this.offline) throw new TypeError('fetch failed')
        if (!runtime.alive) return null
        if (this.kernelProbeFailures > 0) {
          this.kernelProbeFailures -= 1
          throw new Error('Checking the Jupyter kernel failed with HTTP 503')
        }
        this.tick(runtime)
        const kernel = runtime.kernels.get(kernelId)
        return kernel ? (kernel.busy ? 'busy' : 'idle') : null
      },
      interruptKernel: async (kernelId): Promise<void> => {
        guard('Interrupting')
        const trainer = runtime.trainer
        if (trainer && !trainer.done && !this.ignoreInterrupt && runtime.kernels.has(kernelId)) {
          runtime.files.set(this.strip(trainer.info.exitCodePath), Buffer.from('130'))
          trainer.done = true
          for (const kernel of runtime.kernels.values()) kernel.busy = false
          trainer.finishCell({ status: 'ok', ename: null, evalue: null, traceback: [] })
        }
      },
      deleteKernel: async (kernelId): Promise<void> => {
        guard('Deleting kernel')
        if (!this.ignoreKernelDelete) runtime.kernels.delete(kernelId)
        if (runtime.trainer) runtime.trainer.done = true
      },
      holdConnection: (kernelId, signal, onEvent): Promise<{ connects: number; drops: number }> => {
        const hold: Hold = { runtime, signal, onEvent, connected: false }
        this.holds.push(hold)
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            hold.connected = false
            resolve({ connects: 0, drops: 0 })
          }, { once: true })
          queueMicrotask(() => {
            if (signal.aborted) return
            if (this.offline || !runtime.alive || !runtime.kernels.has(kernelId)) {
              onEvent?.('keepalive websocket failed', 'failed')
              if (runtime.alive) this.scheduleReconnect(hold)
              return
            }
            hold.connected = true
            onEvent?.('keepalive websocket connected', 'connected')
          })
        })
      },
      execute: async (kernelId, code, hooks): Promise<ExecuteResult> => {
        guard('Kernel websocket')
        if (!runtime.kernels.has(kernelId)) {
          throw new KernelConnectionLostError('Kernel websocket closed (code 1006)')
        }
        const cell = parseCellMarker(code)
        if (cell?.kind === 'training') await this.beforeTrainingOpen?.()
        hooks.onOpen?.()
        return await this.runCell(runtime, kernelId, cell, hooks.onOutput)
      }
    }
    return {
      ...transport,
      waitForServer: stalling('GET api', 'control', transport.waitForServer),
      makeDirectories: stalling('PUT contents', 'other', transport.makeDirectories),
      uploadText: stalling('PUT contents', 'other', transport.uploadText),
      uploadFile: stalling('PUT contents', 'other', transport.uploadFile),
      stat: stalling('GET contents', 'other', transport.stat),
      listDirectory: stalling('GET contents', 'other', transport.listDirectory),
      downloadFile: stalling('GET files', 'other', transport.downloadFile),
      readFrom: stalling('GET files', 'other', transport.readFrom),
      createKernel: stalling('POST kernels', 'control', transport.createKernel),
      getKernelState: stalling('GET kernel', 'control', transport.getKernelState),
      interruptKernel: stalling('POST interrupt', 'control', transport.interruptKernel),
      deleteKernel: stalling('DELETE kernel', 'control', transport.deleteKernel),
      execute: stalling('Opening the kernel connection', 'control', transport.execute)
    }
  }
}
