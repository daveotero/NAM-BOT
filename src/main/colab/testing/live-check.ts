// Live check of the Colab session engine against real Colab: the real engine, API client and
// Jupyter transport, driven from a terminal. Not part of the app and not run by `npm test`;
// every run uses a real Google account's Colab allowance, so run it deliberately.
//
// It never opens a browser sign-in. It reads an OAuth client file and a saved sign-in named
// by environment variables, keeps refreshed tokens in memory only, and never prints or
// writes token material:
//
//   NAM_BOT_COLAB_CLIENT_FILE  Google "Desktop app" OAuth client JSON
//   NAM_BOT_COLAB_TOKEN_FILE   JSON with refreshToken, accessToken, accessTokenExpiresAt
//   NAM_BOT_COLAB_WORK_DIR     folder for state, workspaces, results and logs (outside the repository)
//   NAM_BOT_COLAB_INPUT        capture input wav
//   NAM_BOT_COLAB_OUTPUT       capture output wav
//
// Build it outside the repository's output folders and run it with the repository's packages:
//
//   npx esbuild src/main/colab/testing/live-check.ts --bundle --platform=node --format=cjs \
//     --external:electron --outfile=<temp folder>/live-check.cjs
//   NODE_PATH=<repository>/node_modules node <temp folder>/live-check.cjs <command>
//
// Commands (events.log and engine.log in the work folder hold the result):
//   list          read-only: the account's plan, GPUs and runtimes
//   plain         one 20-epoch training through createColabTrainingService, then waits for the
//                 release and lists the runtimes (1 runtime creation)
//   sequence-a    paid account: a plain training, a second one on the same runtime with the
//                 network cut for 45 s, a third during which the process exits without notice
//   sequence-b    run right after sequence-a: re-attaches to the third training, cancels a
//                 fourth, deletes its own runtime during a fifth (resume from a checkpoint on a
//                 new runtime), then lets keep-warm release it (sequence-a + b: 2 creations)
//   lost-runtime  only the lost-runtime training, then "release now" (2 creations)
//   cleanup       deletes runtimes named in this work folder's state file, nothing else
//
// Google's limits are the risk (docs/colab-limits-and-policy.md): keep creations few, never
// loop, and stop on any refusal. The checks only delete runtimes the engine itself created.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { ColabAuthManager } from '../auth-manager'
import { ColabApiClient } from '../colab-api'
import { RuntimeTransport, systemClock, TransportFactory } from '../engine-types'
import { createColabTrainingService } from '../index'
import { HeaderWebSocket, HeaderWebSocketFactory, JupyterRuntimeClient, RuntimeConnectionProvider } from '../jupyter-transport'
import { parseDesktopClientJson } from '../oauth'
import { ColabSessionEngine } from '../session-engine'
import { EngineTimings } from '../session-policy'
import { parseState } from '../session-state'
import { createUpgradeWebSocket } from '../websocket-client'
import {
  ColabJobHandlers,
  ColabJobRequest,
  ColabJobRestart,
  ColabJobResult,
  ColabLogger,
  ColabOAuthClientConfig,
  ColabSessionStatus,
  ColabSettings,
  ColabStateStore,
  ColabStoredTokens,
  ColabTokenStore,
  ColabTrainingService
} from '../../types/colab'
import { DEFAULT_PRESET_ID, getBuiltInPreset, JobSpec } from '../../../shared/training'

function env(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Set ${name}`)
  }
  return value
}

const WORK = env('NAM_BOT_COLAB_WORK_DIR')
mkdirSync(WORK, { recursive: true })
const T0 = Date.now()

function stamp(): string {
  return `${new Date().toISOString().slice(11, 19)} +${String(Math.round((Date.now() - T0) / 1000)).padStart(4, ' ')}s`
}

function say(line: string): void {
  const text = `[${stamp()}] ${line}`
  console.log(text)
  appendFileSync(join(WORK, 'events.log'), `${text}\n`, 'utf8')
}

const logger: ColabLogger = {
  info: (message, ...details) => appendFileSync(join(WORK, 'engine.log'), `[${stamp()}] INFO  ${message} ${details.map((d) => (typeof d === 'string' ? d : JSON.stringify(d))).join(' ')}\n`),
  warn: (message, ...details) => appendFileSync(join(WORK, 'engine.log'), `[${stamp()}] WARN  ${message} ${details.map((d) => (typeof d === 'string' ? d : JSON.stringify(d))).join(' ')}\n`),
  error: (message, ...details) => appendFileSync(join(WORK, 'engine.log'), `[${stamp()}] ERROR ${message} ${details.map((d) => (typeof d === 'string' ? d : JSON.stringify(d))).join(' ')}\n`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads the saved sign-in once; refreshed tokens stay in memory and are never written back. */
class ReadOnlyFileTokenStore implements ColabTokenStore {
  private tokens: ColabStoredTokens | null

  constructor(path: string) {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(value) || typeof value.refreshToken !== 'string' || typeof value.accessToken !== 'string' || typeof value.accessTokenExpiresAt !== 'number') {
      throw new Error('The token file is not a saved Colab sign-in')
    }
    this.tokens = {
      refreshToken: value.refreshToken,
      accessToken: value.accessToken,
      accessTokenExpiresAt: value.accessTokenExpiresAt,
      scope: typeof value.scope === 'string' ? value.scope : '',
      obtainedAt: typeof value.obtainedAt === 'string' ? value.obtainedAt : new Date(0).toISOString()
    }
  }

  load(): ColabStoredTokens | null {
    return this.tokens
  }

  save(tokens: ColabStoredTokens): void {
    this.tokens = tokens
  }

  clear(): void {
    this.tokens = null
  }
}

class FileStateStore implements ColabStateStore {
  constructor(private readonly path: string) {}
  load(): string | null {
    return existsSync(this.path) ? readFileSync(this.path, 'utf8') : null
  }
  save(serialized: string): void {
    writeFileSync(this.path, serialized, 'utf8')
  }
  clear(): void {
    rmSync(this.path, { force: true })
  }
}

const STATE_PATH = join(WORK, 'state.json')

function oauthClient(): ColabOAuthClientConfig {
  return parseDesktopClientJson(readFileSync(env('NAM_BOT_COLAB_CLIENT_FILE'), 'utf8'))
}

const noBrowser = async (): Promise<void> => {
  throw new Error('The live check never opens a browser sign-in')
}

/** A separate, read-only look at the account: which runtimes exist. */
function createObserverApi(): ColabApiClient {
  const auth = new ColabAuthManager({
    oauthClient: oauthClient(),
    tokenStore: new ReadOnlyFileTokenStore(env('NAM_BOT_COLAB_TOKEN_FILE')),
    openExternal: noBrowser,
    logger,
    clock: systemClock
  })
  return new ColabApiClient(() => auth.getAccessToken())
}

async function listRuntimes(api: ColabApiClient, label: string): Promise<string[]> {
  const runtimes = await api.listRuntimes()
  const names = runtimes.map((runtime) => `${runtime.name} (${runtime.runtimeSpec?.accelerator ?? '?'})`)
  say(`LISTING ${label}: ${runtimes.length} runtime(s) on the account${names.length > 0 ? `: ${names.join(', ')}` : ''}`)
  return runtimes.map((runtime) => runtime.name)
}

// ---------------------------------------------------------------------------------------
// Fault injection at the network edge (sequence-a, sequence-b and lost-runtime only)
// ---------------------------------------------------------------------------------------

const fault = { outage: false }
const sockets = new Set<HeaderWebSocket>()

const socketFactory: HeaderWebSocketFactory = (url, headers) => {
  if (fault.outage) {
    throw new Error('simulated network outage')
  }
  const socket = createUpgradeWebSocket(url, headers)
  sockets.add(socket)
  socket.addEventListener('close', () => {
    sockets.delete(socket)
  })
  return socket
}

/** Cuts the TCP connections under every open kernel websocket, as a dropped network does. */
function cutSockets(): number {
  let cut = 0
  for (const socket of [...sockets]) {
    const raw: unknown = Reflect.get(socket, 'socket')
    if (isRecord(raw) && typeof raw.destroy === 'function') {
      Reflect.apply(raw.destroy, raw, [])
      cut += 1
    }
  }
  return cut
}

function installFetchOutage(): void {
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => (fault.outage ? Promise.reject(new TypeError('fetch failed')) : realFetch(input, init))
}

interface Tap {
  fullLogs: Map<string, Buffer>
  cells: string[]
  checkpoints: Array<{ at: number; remotePath: string }>
  onCheckpoint: ((remotePath: string) => void) | null
  transports: JupyterRuntimeClient[]
}

const tap: Tap = { fullLogs: new Map<string, Buffer>(), cells: [], checkpoints: [], onCheckpoint: null, transports: [] }

/** Passes every call through to the real transport and notes what the engine did. */
function observe(inner: JupyterRuntimeClient): RuntimeTransport {
  tap.transports.push(inner)
  return {
    waitForServer: (timeoutMs) => inner.waitForServer(timeoutMs),
    makeDirectories: (path) => inner.makeDirectories(path),
    uploadText: (remotePath, text) => inner.uploadText(remotePath, text),
    uploadFile: (localPath, remotePath, onProgress, signal) => inner.uploadFile(localPath, remotePath, onProgress, signal),
    stat: (remotePath) => inner.stat(remotePath),
    listDirectory: (remotePath) => inner.listDirectory(remotePath),
    downloadFile: async (remotePath, localPath) => {
      const bytes = await inner.downloadFile(remotePath, localPath)
      if (/checkpoint_epoch_/.test(remotePath)) {
        tap.checkpoints.push({ at: Date.now(), remotePath })
        tap.onCheckpoint?.(remotePath)
      }
      return bytes
    },
    readFrom: async (remotePath, offset) => {
      const result = await inner.readFrom(remotePath, offset)
      if (remotePath.endsWith('/exit-code.txt') && result && result.length > 0) {
        const workspace = remotePath.slice(0, -'/exit-code.txt'.length)
        if (!tap.fullLogs.has(workspace)) {
          // The trainer has exited, so the log is complete: keep a copy to compare against.
          const full = await inner.readFrom(`${workspace}/train.log`, 0)
          if (full) tap.fullLogs.set(workspace, full)
        }
      }
      return result
    },
    createKernel: () => inner.createKernel(),
    getKernelState: (kernelId) => inner.getKernelState(kernelId),
    interruptKernel: (kernelId) => inner.interruptKernel(kernelId),
    deleteKernel: (kernelId) => inner.deleteKernel(kernelId),
    holdConnection: (kernelId, signal, onEvent) => inner.holdConnection(kernelId, signal, onEvent),
    execute: (kernelId, code, hooks, options) => {
      tap.cells.push(code.split('\n', 1)[0].slice(0, 60))
      return inner.execute(kernelId, code, hooks, options)
    }
  }
}

function createInstrumentedEngine(settings: ColabSettings, timings: Partial<EngineTimings>): { engine: ColabSessionEngine; api: ColabApiClient } {
  installFetchOutage()
  const auth = new ColabAuthManager({
    oauthClient: oauthClient(),
    tokenStore: new ReadOnlyFileTokenStore(env('NAM_BOT_COLAB_TOKEN_FILE')),
    openExternal: noBrowser,
    logger,
    clock: systemClock
  })
  const api = new ColabApiClient(() => auth.getAccessToken())
  const createTransport: TransportFactory = (runtime) => {
    if (!runtime.connectionInfo) {
      throw new Error('Colab runtime has no connection info')
    }
    return observe(new JupyterRuntimeClient(new RuntimeConnectionProvider(api, runtime.name, runtime.connectionInfo), socketFactory))
  }
  const engine = new ColabSessionEngine({ auth, api, createTransport, stateStore: new FileStateStore(STATE_PATH), clock: systemClock, logger, settings, timings })
  return { engine, api }
}

// ---------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------

function watchStatus(service: ColabTrainingService): ColabSessionStatus[] {
  const seen: ColabSessionStatus[] = []
  let last = ''
  const show = (status: ColabSessionStatus): void => {
    // Upload percentages would flood the timeline.
    const message = status.message.replace(/: \d+%$/, ': n%')
    const key = JSON.stringify([status.phase, message, status.guidance?.code, status.guidance?.title, status.nextRetryAt, status.warmUntil, status.reconnectCount, status.runtime?.id, status.jobId])
    if (key === last) return
    last = key
    seen.push(status)
    const parts = [
      `STATUS ${status.phase}`,
      status.jobId ? `job=${status.jobId}` : '',
      `"${message}"`,
      status.guidance ? `guidance=${status.guidance.code}/${status.guidance.severity} "${status.guidance.title}"` : '',
      status.runtime ? `runtime=${status.runtime.id.slice(-8)} ${status.runtime.gpu}` : '',
      status.nextRetryAt ? `nextRetryAt=${status.nextRetryAt}` : '',
      status.warmUntil ? `warmUntil=${status.warmUntil.slice(11, 19)}` : '',
      status.reconnectCount > 0 ? `reconnects=${status.reconnectCount}` : ''
    ]
    say(parts.filter((part) => part.length > 0).join(' | '))
  }
  service.onStatus(show)
  show(service.getStatus())
  return seen
}

function buildRequest(jobId: string, epochs: number, latency: 'auto' | 'manual'): ColabJobRequest {
  const now = new Date().toISOString()
  const outputRootDir = join(WORK, 'out', jobId)
  const job: JobSpec = {
    id: jobId,
    name: `Colab live check ${jobId}`,
    createdAt: now,
    updatedAt: now,
    presetId: DEFAULT_PRESET_ID,
    appendPresetToModelFileName: true,
    appendEsrToModelFileName: true,
    saveTrainingImage: false,
    saveTrainingHtml: false,
    copyFinalModelToOutputAudioFolder: false,
    inputAudioPath: env('NAM_BOT_COLAB_INPUT'),
    inputAudioIsDefault: true,
    outputAudioPath: env('NAM_BOT_COLAB_OUTPUT'),
    outputRootDir,
    outputRootDirIsDefault: false,
    metadata: { name: 'Colab live check', modeledBy: 'NAM-BOT live check' },
    trainingOverrides: latency === 'auto' ? { epochs, latencyMode: 'auto' } : { epochs, latencyMode: 'manual', latencySamples: 0 },
    stopping: { mode: 'fixed', level: 'balanced', maxEpochs: null },
    trainingTarget: 'colab'
  }
  return { jobId, job, preset: getBuiltInPreset(DEFAULT_PRESET_ID), workspaceDir: join(WORK, 'workspaces', jobId), outputRootDir, noPlots: true }
}

interface Recorder {
  terminal: string
  terminalPath: string
  logs: string[]
  started: Array<{ resumed: boolean; gpu: string; runtimeId: string; at: number }>
  epochs: Array<{ epoch: number; esr: number | null; at: number }>
  restarts: ColabJobRestart[]
  onEpoch: ((epoch: number) => void) | null
}

function startJob(service: ColabTrainingService, request: ColabJobRequest, tag: string): { promise: Promise<ColabJobResult>; recorder: Recorder; startedAt: number } {
  const recorder: Recorder = { terminal: '', terminalPath: join(WORK, `${request.jobId}.${tag}.terminal.txt`), logs: [], started: [], epochs: [], restarts: [], onEpoch: null }
  writeFileSync(recorder.terminalPath, '', 'utf8')
  const handlers: ColabJobHandlers = {
    onTerminalData: (chunk) => {
      recorder.terminal += chunk
      appendFileSync(recorder.terminalPath, chunk, 'utf8')
    },
    onLog: (message) => {
      recorder.logs.push(message)
      say(`  LOG[${request.jobId}] ${message}`)
    },
    onStarted: (info) => {
      recorder.started.push({ resumed: info.resumed, gpu: info.runtime.gpu, runtimeId: info.runtime.id, at: Date.now() })
      say(`  STARTED[${request.jobId}] resumed=${String(info.resumed)} gpu=${info.runtime.gpu} runtime=${info.runtime.id.slice(-8)}`)
    },
    onEpochProgress: (epoch, esr) => {
      recorder.epochs.push({ epoch, esr, at: Date.now() })
      if (epoch === 1 || epoch % 5 === 0) say(`  EPOCH[${request.jobId}] ${epoch} esr=${esr === null ? 'n/a' : esr.toFixed(5)}`)
      recorder.onEpoch?.(epoch)
    },
    onLatencyAnalysis: (analysis) => {
      say(`  LATENCY[${request.jobId}] ok=${String(analysis.ok)} recommended=${String(analysis.recommendedLatency)} inputVersion=${String(analysis.inputVersion)} error=${String(analysis.errorMessage)}`)
    },
    onRestarted: (restart) => {
      recorder.restarts.push(restart)
      say(`  RESTARTED[${request.jobId}] reason=${restart.reason} resumedFromCheckpoint=${String(restart.resumedFromCheckpoint)} fromEpoch=${restart.resumedFromEpoch} count=${restart.restartCount}`)
    }
  }
  say(`JOB ${request.jobId}: handing to the engine (${String(request.job.trainingOverrides.epochs)} epochs, latency ${String(request.job.trainingOverrides.latencyMode)})`)
  return { promise: service.runJob(request, handlers), recorder, startedAt: Date.now() }
}

function findFiles(dir: string, match: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...findFiles(path, match))
    else if (match(entry.name)) found.push(path)
  }
  return found
}

function summarize(request: ColabJobRequest, result: ColabJobResult, recorder: Recorder, startedAt: number): void {
  const models = findFiles(request.outputRootDir, (name) => name.endsWith('.nam'))
  const esrPath = join(request.workspaceDir, 'esr-history.jsonl')
  const esrEpochs = existsSync(esrPath)
    ? readFileSync(esrPath, 'utf8').split('\n').filter((line) => line.trim().length > 0).map((line): number => {
        const record: unknown = JSON.parse(line)
        return isRecord(record) && typeof record.epoch === 'number' ? record.epoch : -1
      })
    : []
  const contiguous = esrEpochs.every((epoch, index) => epoch === index + 1)
  say(`RESULT ${request.jobId}: outcome=${result.outcome} exitCode=${String(result.exitCode)} gpu=${String(result.gpu)} epochs=${result.epochsCompleted} lastEsr=${result.lastEsr === null ? 'n/a' : result.lastEsr.toFixed(5)} reconnects=${result.reconnectCount} restarts=${result.restartCount} queueWait=${(result.queueWaitMs / 1000).toFixed(1)}s total=${((Date.now() - startedAt) / 1000).toFixed(0)}s`)
  say(`  message: ${result.message}${result.guidance ? ` | guidance=${result.guidance.code} "${result.guidance.title}"` : ''}`)
  say(`  downloaded ${result.downloadedFiles.length} file(s); model(s): ${models.map((path) => `${path.slice(request.outputRootDir.length + 1)} ${statSync(path).size}B`).join(', ') || 'none'}`)
  say(`  local esr-history: ${esrEpochs.length} record(s), epochs ${esrEpochs[0] ?? '-'}..${esrEpochs[esrEpochs.length - 1] ?? '-'}, one per epoch in order: ${String(contiguous)}`)
  say(`  terminal: ${Buffer.byteLength(recorder.terminal, 'utf8')} bytes`)
}

/** Compares what the handlers received with the complete train.log read from the runtime. */
function checkOutput(request: ColabJobRequest, received: string, label: string): boolean {
  const workspace = `content/nam-bot/jobs/${request.jobId}`
  const full = tap.fullLogs.get(workspace)
  if (!full) {
    say(`OUTPUT ${label}: no copy of the remote log to compare with`)
    return false
  }
  const expected = full.toString('utf8')
  const same = expected === received
  say(`OUTPUT ${label}: remote train.log ${full.length} bytes, received ${Buffer.byteLength(received, 'utf8')} bytes, identical: ${String(same)}`)
  if (!same) {
    let index = 0
    while (index < expected.length && index < received.length && expected[index] === received[index]) index += 1
    say(`  first difference at character ${index}: remote ${JSON.stringify(expected.slice(index, index + 80))} vs received ${JSON.stringify(received.slice(index, index + 80))}`)
  }
  return same
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(what: string, check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await sleepMs(500)
  }
  say(`TIMEOUT waiting for ${what}`)
  return false
}

async function withWatchdog(service: ColabTrainingService, jobId: string, promise: Promise<ColabJobResult>, minutes: number): Promise<ColabJobResult> {
  const timer = setTimeout(() => {
    say(`WATCHDOG: ${jobId} ran longer than ${minutes} minutes; canceling`)
    void service.cancelJob(jobId)
  }, minutes * 60_000)
  try {
    return await promise
  } finally {
    clearTimeout(timer)
  }
}

function trainerLines(text: string, pattern: RegExp, limit: number): string[] {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    const latest = line.split('\r').filter((part) => part.trim().length > 0).pop()
    if (latest && pattern.test(latest)) lines.push(latest.trim().slice(0, 220))
  }
  return lines.slice(0, limit)
}

const PAID_SETTINGS: ColabSettings = { enabled: true, trainingLocation: 'colab', preferredGpu: 'auto', keepWarmMinutes: 10, maxQueueWaitMinutes: 2, fallbackToLocal: false, releaseOnQuit: false }

// ---------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------

async function commandList(): Promise<void> {
  const api = createObserverApi()
  say(`ACCOUNT tier=${await api.getSubscriptionTier()}`)
  const specs = await api.listRuntimeSpecs()
  say(`GPUS ${specs.filter((spec) => spec.key.variant === 'VARIANT_GPU').map((spec) => `${spec.key.accelerator}/${spec.key.shape.replace('SHAPE_', '')}${spec.eligible ? '' : '(not eligible)'}`).join(' ')}`)
  await listRuntimes(api, 'now')
}

/** Deletes only runtimes this work folder's state file says the engine created. */
async function commandCleanup(): Promise<void> {
  const api = createObserverApi()
  const state = parseState(existsSync(STATE_PATH) ? readFileSync(STATE_PATH, 'utf8') : null)
  const ours = new Set<string>(state.knownRuntimes)
  if (state.runtime) ours.add(state.runtime.name)
  const listed = await listRuntimes(api, 'before cleanup')
  for (const name of ours) {
    if (listed.includes(name)) {
      await api.deleteRuntime(name)
      say(`CLEANUP deleted ${name}`)
    }
  }
  await listRuntimes(api, 'after cleanup')
}

async function commandPlain(): Promise<void> {
  const observer = createObserverApi()
  await listRuntimes(observer, 'before')
  const service = createColabTrainingService({
    oauthClient: oauthClient(),
    tokenStore: new ReadOnlyFileTokenStore(env('NAM_BOT_COLAB_TOKEN_FILE')),
    stateStore: new FileStateStore(STATE_PATH),
    openExternal: noBrowser,
    // One minute of keep-warm (paid plans; free ones release after 30 seconds) and no waiting
    // in line: a refusal ends the check instead of retrying.
    settings: { enabled: true, trainingLocation: 'colab', preferredGpu: 'auto', keepWarmMinutes: 1, maxQueueWaitMinutes: 1, fallbackToLocal: false, releaseOnQuit: true },
    logger
  })
  let failed = false
  try {
    await service.getResumableJobs()
    watchStatus(service)
    say(`AUTH ${JSON.stringify(service.getAuthState())}`)
    say(`GPU OPTIONS ${JSON.stringify(await service.listGpuOptions())}`)
    const request = buildRequest('f1', 20, 'auto')
    const run = startJob(service, request, 'plain')
    const result = await withWatchdog(service, 'f1', run.promise, 15)
    summarize(request, result, run.recorder, run.startedAt)
    for (const line of trainerLines(run.recorder.terminal, /Epoch 19|Traceback|Error|Exported|exited/i, 8)) say(`  | ${line}`)
    failed = result.outcome !== 'completed' || result.exitCode !== 0
    const finishedAt = Date.now()
    await listRuntimes(observer, 'right after the job')
    const released = await waitFor('the runtime to be released', () => service.getStatus().phase === 'idle' && service.getStatus().runtime === null, 120_000)
    say(`RELEASE after the last job: ${released ? `${((Date.now() - finishedAt) / 1000).toFixed(0)} s` : 'did not happen in 120 s'}`)
    failed = failed || !released
  } catch (error) {
    failed = true
    say(`ERROR ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  } finally {
    await service.releaseRuntime().catch((error: unknown) => say(`release failed: ${String(error)}`))
    await service.dispose().catch((error: unknown) => say(`dispose failed: ${String(error)}`))
    await sleepMs(3_000)
    const left = await listRuntimes(observer, 'at the end')
    say(`NAM-BOT runtimes left on the account: ${left.filter((name) => name.includes('nam-bot-')).length}`)
  }
  process.exit(failed ? 2 : 0)
}

async function abortRun(engine: ColabSessionEngine, api: ColabApiClient, reason: string): Promise<never> {
  say(`ABORT ${reason}`)
  fault.outage = false
  await engine.releaseRuntime().catch((error: unknown) => say(`release failed: ${String(error)}`))
  await engine.dispose().catch((error: unknown) => say(`dispose failed: ${String(error)}`))
  await sleepMs(3_000)
  await listRuntimes(api, 'after abort').catch((error: unknown) => say(`listing failed: ${String(error)}`))
  process.exit(2)
}

async function commandSequenceA(): Promise<void> {
  const { engine, api } = createInstrumentedEngine(PAID_SETTINGS, {})
  try {
    await engine.whenReady()
    await listRuntimes(api, 'before')
    watchStatus(engine)
    say(`AUTH ${JSON.stringify(engine.getAuthState())}`)
    say(`GPU OPTIONS ${JSON.stringify(await engine.listGpuOptions())}`)

    // 1. A plain short training, with the latency analyzer on Colab.
    const request1 = buildRequest('p1', 20, 'auto')
    const run1 = startJob(engine, request1, 'a')
    const result1 = await withWatchdog(engine, 'p1', run1.promise, 15)
    summarize(request1, result1, run1.recorder, run1.startedAt)
    checkOutput(request1, run1.recorder.terminal, 'p1')
    if (result1.outcome !== 'completed' || result1.exitCode !== 0) await abortRun(engine, api, 'the first training did not complete')
    const runtime1 = run1.recorder.started[0]?.runtimeId ?? ''
    await sleepMs(20_000)
    say(`BETWEEN JOBS: status ${engine.getStatus().phase}, warmUntil ${String(engine.getStatus().warmUntil)}`)

    // 2. Back to back on the same runtime, with the network cut for 45 seconds mid-run.
    const request2 = buildRequest('p2', 20, 'manual')
    const run2 = startJob(engine, request2, 'a')
    let cut = false
    run2.recorder.onEpoch = (epoch): void => {
      if (epoch >= 5 && !cut) {
        cut = true
        fault.outage = true
        say(`FAULT: network cut at epoch ${epoch} (${cutSockets()} kernel socket(s) destroyed, every request fails)`)
        setTimeout(() => {
          fault.outage = false
          say('FAULT: network back')
        }, 45_000)
      }
    }
    const result2 = await withWatchdog(engine, 'p2', run2.promise, 15)
    summarize(request2, result2, run2.recorder, run2.startedAt)
    checkOutput(request2, run2.recorder.terminal, 'p2 (across the outage)')
    say(`SAME RUNTIME for p1 and p2: ${String(runtime1 !== '' && runtime1 === run2.recorder.started[0]?.runtimeId)}`)
    if (result2.outcome !== 'completed' || result2.exitCode !== 0) await abortRun(engine, api, 'the second training did not complete')
    await listRuntimes(api, 'after two jobs')

    // 3. The process dies mid-run (no dispose): the next process has to find the training again.
    const request3 = buildRequest('p3', 30, 'manual')
    const run3 = startJob(engine, request3, 'a')
    run3.recorder.onEpoch = (epoch): void => {
      if (epoch >= 7) {
        const state = parseState(readFileSync(STATE_PATH, 'utf8'))
        say(`KILL: process exits at epoch ${epoch} without telling the engine; saved job=${String(state.job?.jobId)} logOffset=${String(state.job?.logOffset)}, delivered so far ${Buffer.byteLength(run3.recorder.terminal, 'utf8')} bytes`)
        writeFileSync(join(WORK, 'handoff.json'), JSON.stringify({ at: Date.now(), runtime: run3.recorder.started[0]?.runtimeId ?? null }), 'utf8')
        process.exit(0)
      }
    }
    const result3 = await withWatchdog(engine, 'p3', run3.promise, 15)
    summarize(request3, result3, run3.recorder, run3.startedAt)
    await abortRun(engine, api, 'the third training ended before the process was killed')
  } catch (error) {
    await abortRun(engine, api, error instanceof Error ? error.stack ?? error.message : String(error))
  }
}

async function commandSequenceB(): Promise<void> {
  if (!existsSync(join(WORK, 'handoff.json'))) {
    throw new Error('sequence-a did not hand over a running training')
  }
  const saved = parseState(readFileSync(STATE_PATH, 'utf8'))
  say(`RESTART: saved state has runtime=${String(saved.runtime?.name.slice(-8))} kernel=${saved.runtime?.kernelId ? 'yes' : 'no'} job=${String(saved.job?.jobId)} logOffset=${String(saved.job?.logOffset)}`)
  const { engine, api } = createInstrumentedEngine(PAID_SETTINGS, { checkpointMirrorMs: 30_000, maxJobRestarts: 2 })
  try {
    // 3b. Re-attach to the training the killed process left running.
    const resumable = await engine.getResumableJobs()
    say(`RESUMABLE ${JSON.stringify(resumable)}`)
    watchStatus(engine)
    if (!resumable.includes('p3')) await abortRun(engine, api, 'the saved training was not offered for re-attach')
    const request3 = buildRequest('p3', 30, 'manual')
    const run3 = startJob(engine, request3, 'b')
    const result3 = await withWatchdog(engine, 'p3', run3.promise, 15)
    summarize(request3, result3, run3.recorder, run3.startedAt)
    const before = readFileSync(join(WORK, 'p3.a.terminal.txt'))
    const offset = saved.job?.logOffset ?? 0
    const stitched = Buffer.concat([before.subarray(0, offset), Buffer.from(run3.recorder.terminal, 'utf8')]).toString('utf8')
    say(`RE-ATTACH: first process delivered ${before.length} bytes, saved offset ${offset}, so ${before.length - offset} bytes are delivered twice; resumed=${String(run3.recorder.started[0]?.resumed)}`)
    checkOutput(request3, stitched, 'p3 (first process up to the saved offset + second process)')
    if (result3.outcome !== 'completed' || result3.exitCode !== 0) await abortRun(engine, api, 'the re-attached training did not complete')
    const runtimeA = run3.recorder.started[0]?.runtimeId ?? ''
    await listRuntimes(api, 'after the re-attached job')

    // 4. Cancel mid-run.
    const request4 = buildRequest('p4', 30, 'manual')
    const run4 = startJob(engine, request4, 'b')
    let cancelAt = 0
    run4.recorder.onEpoch = (epoch): void => {
      if (epoch >= 4 && cancelAt === 0) {
        cancelAt = Date.now()
        say(`CANCEL: cancelJob at epoch ${epoch}`)
        void engine.cancelJob('p4')
      }
    }
    const result4 = await withWatchdog(engine, 'p4', run4.promise, 15)
    summarize(request4, result4, run4.recorder, run4.startedAt)
    say(`CANCEL took ${((Date.now() - cancelAt) / 1000).toFixed(1)} s; status now ${engine.getStatus().phase}; runtime kept: ${String(engine.getStatus().runtime?.id === runtimeA)}`)
    const kernelId = parseState(readFileSync(STATE_PATH, 'utf8')).runtime?.kernelId ?? null
    const transport = tap.transports[tap.transports.length - 1]
    say(`KERNEL after cancel: id ${kernelId ? 'kept' : 'replaced on next job'}, state ${kernelId && transport ? String(await transport.getKernelState(kernelId)) : 'n/a'}`)
    for (const line of trainerLines(run4.recorder.terminal, /interrupt|Traceback|Error|Exported|exited/i, 6)) say(`  | ${line}`)
    if (result4.outcome !== 'canceled') await abortRun(engine, api, 'the cancel did not end the job as canceled')

    // 5. Lose the runtime mid-run: delete our own runtime from outside the engine.
    const request5 = buildRequest('p5', 30, 'manual')
    const run5 = startJob(engine, request5, 'b')
    let deleted = false
    tap.onCheckpoint = (remotePath): void => {
      const match = /checkpoint_epoch_(?:epoch=)?(\d+)\.ckpt$/.exec(remotePath)
      const epochs = match ? Number.parseInt(match[1], 10) + 1 : 0
      say(`  MIRRORED checkpoint of epoch ${epochs}`)
      const victim = engine.getStatus().runtime?.id
      if (epochs >= 8 && !deleted && victim && run5.recorder.restarts.length === 0) {
        deleted = true
        setTimeout(() => {
          say(`FAULT: deleting our own runtime ${victim.slice(-8)} from outside the engine`)
          api.deleteRuntime(victim).then(() => say('FAULT: runtime deleted'), (error: unknown) => say(`FAULT: delete failed: ${String(error)}`))
        }, 4_000)
      }
    }
    const result5 = await withWatchdog(engine, 'p5', run5.promise, 25)
    tap.onCheckpoint = null
    summarize(request5, result5, run5.recorder, run5.startedAt)
    say(`RUNTIMES used by p5: ${run5.recorder.started.map((entry) => `${entry.runtimeId.slice(-8)}`).join(' -> ')}; restarts: ${JSON.stringify(run5.recorder.restarts.map((restart) => ({ reason: restart.reason, resumed: restart.resumedFromCheckpoint, fromEpoch: restart.resumedFromEpoch })))}`)
    const marker = run5.recorder.terminal.lastIndexOf('Restor')
    const resumedPart = marker >= 0 ? run5.recorder.terminal.slice(Math.max(0, marker - 400)) : run5.recorder.terminal.slice(-6000)
    for (const line of trainerLines(resumedPart, /Restor|ckpt|checkpoint|Traceback|Error|error|Warning|Epoch \d+: +100%|Exported|exited|interrupted/, 30)) say(`  | ${line}`)
    const packed = findFiles(request5.outputRootDir, (name) => name === 'packed_best.json')
    for (const path of packed) say(`  packed_best.json: ${readFileSync(path, 'utf8').replace(/\s+/g, ' ').slice(0, 700)}`)
    say(`CELLS the engine ran in this process: ${JSON.stringify(tap.cells)}`)
    await listRuntimes(api, 'after the lost-runtime job')

    // 6. Keep-warm, then release by the engine itself.
    say(`KEEP-WARM: status ${engine.getStatus().phase}, warmUntil ${String(engine.getStatus().warmUntil)}; shortening keep-warm to 1 minute`)
    const idleSince = Date.now()
    engine.updateSettings({ ...PAID_SETTINGS, keepWarmMinutes: 1 })
    const released = await waitFor('the engine to release the idle runtime', () => engine.getStatus().phase === 'idle' && engine.getStatus().runtime === null, 150_000)
    say(`KEEP-WARM release: ${released ? `after ${((Date.now() - idleSince) / 1000).toFixed(0)} s` : 'did not happen'}`)
    await sleepMs(3_000)
    const left = await listRuntimes(api, 'at the end')
    say(`NAM-BOT runtimes left on the account: ${left.filter((name) => name.includes('nam-bot-')).length}`)
    await engine.dispose()
    process.exit(result5.outcome === 'completed' && result5.exitCode === 0 && released ? 0 : 3)
  } catch (error) {
    await abortRun(engine, api, error instanceof Error ? error.stack ?? error.message : String(error))
  }
}

/** One job that loses its runtime mid-run, with a close look at how the lost runtime answers. */
async function commandLostRuntime(): Promise<void> {
  const { engine, api } = createInstrumentedEngine(PAID_SETTINGS, { checkpointMirrorMs: 30_000, maxJobRestarts: 2 })
  try {
    await engine.whenReady()
    await listRuntimes(api, 'before')
    watchStatus(engine)
    const request = buildRequest(`p6-${Date.now().toString(36)}`, 30, 'manual')
    const run = startJob(engine, request, 'c')
    let deleted = false
    let probing = false
    tap.onCheckpoint = (remotePath): void => {
      const match = /checkpoint_epoch_(?:epoch=)?(\d+)\.ckpt$/.exec(remotePath)
      const epochs = match ? Number.parseInt(match[1], 10) + 1 : 0
      say(`  MIRRORED checkpoint of epoch ${epochs}`)
      const victim = engine.getStatus().runtime?.id
      if (epochs >= 8 && !deleted && victim && run.recorder.restarts.length === 0) {
        deleted = true
        setTimeout(() => {
          say(`FAULT: deleting our own runtime ${victim.slice(-8)} from outside the engine`)
          api.deleteRuntime(victim).then(() => {
            say('FAULT: delete call returned')
            probing = true
            const probe = (): void => {
              if (!probing || run.recorder.restarts.length > 0) return
              api.getRuntime(victim).then(
                (runtime) => say(`  PROBE runtimes.get: still there, connectionInfo ${runtime.connectionInfo ? 'present' : 'absent'}`),
                (error: unknown) => say(`  PROBE runtimes.get: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`)
              ).finally(() => setTimeout(probe, 5_000))
            }
            probe()
          }, (error: unknown) => say(`FAULT: delete failed: ${String(error)}`))
        }, 4_000)
      }
    }
    const result = await withWatchdog(engine, request.jobId, run.promise, 25)
    probing = false
    tap.onCheckpoint = null
    summarize(request, result, run.recorder, run.startedAt)
    say(`RUNTIMES used: ${run.recorder.started.map((entry) => entry.runtimeId.slice(-8)).join(' -> ')}; restarts: ${JSON.stringify(run.recorder.restarts.map((restart) => ({ reason: restart.reason, resumed: restart.resumedFromCheckpoint, fromEpoch: restart.resumedFromEpoch })))}`)
    const releaseAt = Date.now()
    await engine.releaseRuntime()
    say(`RELEASE NOW: returned after ${((Date.now() - releaseAt) / 1000).toFixed(1)} s, status ${engine.getStatus().phase}`)
    await sleepMs(3_000)
    const left = await listRuntimes(api, 'at the end')
    say(`NAM-BOT runtimes left on the account: ${left.filter((name) => name.includes('nam-bot-')).length}`)
    await engine.dispose()
    process.exit(result.outcome === 'completed' && result.exitCode === 0 ? 0 : 3)
  } catch (error) {
    await abortRun(engine, api, error instanceof Error ? error.stack ?? error.message : String(error))
  }
}

const command = process.argv[2]
const commands: Record<string, () => Promise<void>> = { list: commandList, cleanup: commandCleanup, plain: commandPlain, 'sequence-a': commandSequenceA, 'sequence-b': commandSequenceB, 'lost-runtime': commandLostRuntime }
const run = commands[command ?? '']
if (!run) {
  console.log('Commands: list | plain | sequence-a | sequence-b | lost-runtime | cleanup')
  process.exit(1)
}
run().catch((error: unknown) => {
  say(`FATAL ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  process.exit(1)
})
