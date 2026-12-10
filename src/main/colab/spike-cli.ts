// Development driver for the Colab training spike. Not part of the app bundle.
// Usage (after `npm run colab:spike:build`):
//   node out/colab-spike/spike-cli.mjs auth  --account main [--url-file path]
//   node out/colab-spike/spike-cli.mjs info  --account main
//   node out/colab-spike/spike-cli.mjs train --account main [--epochs N] [--finish-after N] [--results dir]
//   node out/colab-spike/spike-cli.mjs cleanup --account main
import { randomBytes, randomUUID } from 'crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { request as httpsRequest } from 'https'
import { homedir } from 'os'
import { join } from 'path'
import { DEFAULT_PRESET_ID, getBuiltInPreset } from '../../shared/training'
import { JobSpec, TrainingPresetFile } from '../types/jobs'
import { ColabApiClient, pickCheapestGpuSpec, pickGpuSpec } from './colab-api'
import { readPackedBest, summarizeEpochTimes, summarizeGpuSamples, summarizeProgressRates } from './benchmark'
import { createNodeWebSocket, JupyterRuntimeClient, RuntimeConnectionProvider } from './jupyter-transport'
import { authorizeWithLoopback, COLAB_SCOPE, FileTokenStore, loadDesktopClient } from './oauth'
import { closeRemoteSession, openRemoteSession, releaseRuntime, RemoteSession, RemoteTrainingHooks, runJobOnSession } from './remote-trainer'

const CLIENT_DIR = join(homedir(), 'LocalSync', 'Documents', 'Credentials', 'Google Cloud', 'NAM-BOT')
const CLIENT_FILE = 'client_secret_118903299538-639mqbiuo24kh6earku7a6ib1l0gs2r5.apps.googleusercontent.com.json'
const TOKEN_DIR = join(process.env.APPDATA ?? join(homedir(), '.config'), 'nam-bot-colab-spike')
const DEFAULT_INPUT = join(process.cwd(), 'resources', 'v3_0_0.wav')
const DEFAULT_OUTPUT = 'S:\\Studio Resources\\Neural Amp Modeler\\Captures\\Archspire (Mar 2025)\\Reamps 7-8\\Captures\\Prometheus MesaOS u57.wav'

function readFlag(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : null
}

function stamp(): string {
  return new Date().toISOString().slice(11, 19)
}

function createContext(account: string): { api: ColabApiClient; store: FileTokenStore } {
  if (!/^[a-z0-9-]+$/.test(account)) {
    throw new Error('--account must be a short lowercase label such as main or free')
  }
  const client = loadDesktopClient(join(CLIENT_DIR, CLIENT_FILE))
  const store = new FileTokenStore(join(TOKEN_DIR, `${account}.json`), client)
  return { api: new ColabApiClient(() => store.getAccessToken()), store }
}

async function commandAuth(account: string): Promise<void> {
  const client = loadDesktopClient(join(CLIENT_DIR, CLIENT_FILE))
  const store = new FileTokenStore(join(TOKEN_DIR, `${account}.json`), client)
  const urlFile = readFlag('url-file')
  const tokens = await authorizeWithLoopback({
    client,
    scopes: [COLAB_SCOPE],
    openUrl: (url) => {
      // The spike drives a separate signed-in Chrome profile, so hand the URL over by file.
      if (urlFile) {
        writeFileSync(urlFile, url, 'utf8')
      }
      console.log(`[${stamp()}] Authorization URL ready${urlFile ? ` in ${urlFile}` : ''}; waiting for the browser callback...`)
    }
  })
  store.save(tokens)
  console.log(`[${stamp()}] Signed in; tokens saved for account "${account}" (scope: ${tokens.scope})`)
}

async function commandInfo(account: string): Promise<void> {
  const { api } = createContext(account)
  const [tier, specs, runtimes] = await Promise.all([api.getSubscriptionTier(), api.listRuntimeSpecs(), api.listRuntimes()])
  console.log(JSON.stringify({
    account,
    tier,
    specs: specs.map((spec) => ({ ...spec.key, eligible: spec.eligible })),
    runtimes: runtimes.map((runtime) => ({ name: runtime.name, spec: runtime.runtimeSpec, version: runtime.version }))
  }, null, 2))
}

// Creates a runtime of one accelerator and deletes it at once: tells capacity apart from account limits.
async function commandAssignTest(account: string): Promise<void> {
  const { api } = createContext(account)
  const spec = pickGpuSpec(await api.listRuntimeSpecs(), readFlag('accelerator'))
  if (!spec) throw new Error('No eligible spec for that accelerator')
  const started = Date.now()
  try {
    const runtime = await api.createRuntimeAndWait(spec)
    console.log(`[${stamp()}] ${spec.accelerator} assigned in ${Date.now() - started} ms (${new URL(runtime.connectionInfo?.url ?? 'http://none').host})`)
    console.log(`[${stamp()}] release: ${JSON.stringify(await releaseRuntime(api, runtime.name))}`)
  } catch (error) {
    console.log(`[${stamp()}] ${spec.accelerator} refused after ${Date.now() - started} ms: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Undocumented, read-only endpoint that fastcolab uses for the compute-unit balance.
async function commandUsage(account: string): Promise<void> {
  const { store } = createContext(account)
  const response = await fetch('https://colab.research.google.com/tun/m/ccu-info?authuser=0', {
    headers: { Authorization: `Bearer ${await store.getAccessToken()}`, 'X-Colab-Tunnel': 'Google' }
  })
  const text = await response.text()
  // Colab prefixes JSON with an XSSI guard line.
  console.log(`HTTP ${response.status}: ${text.replace(/^\)\]\}'\s*/, '').slice(0, 1500)}`)
}

async function commandCleanup(account: string): Promise<void> {
  const { api } = createContext(account)
  for (const runtime of await api.listRuntimes()) {
    console.log(`Deleting ${runtime.name}`)
    await api.deleteRuntime(runtime.name)
  }
  console.log(`Remaining runtimes: ${(await api.listRuntimes()).length}`)
}

// Allocates a runtime, inspects the kernel websocket handshake, then deletes the runtime.
async function commandProbeWs(account: string): Promise<void> {
  const { api } = createContext(account)
  const spec = pickCheapestGpuSpec(await api.listRuntimeSpecs())
  if (!spec) throw new Error('No eligible GPU spec')
  const runtime = await api.createRuntimeAndWait(spec)
  try {
    if (!runtime.connectionInfo) throw new Error('No connection info')
    const provider = new RuntimeConnectionProvider(api, runtime.name, runtime.connectionInfo)
    const jupyter = new JupyterRuntimeClient(provider)
    await jupyter.waitForServer()
    const kernelId = await jupyter.createKernel()
    const describeFailure = (error: unknown): string => `execute failed: ${error instanceof Error ? error.message : String(error)}`
    const raw = async (path: string): Promise<string> => {
      try {
        const current = await provider.get()
        const response = await fetch(`${current.url.replace(/\/$/, '')}/${path}`, { headers: { 'X-Colab-Runtime-Proxy-Token': current.token } })
        return `${response.status} ${(await response.text()).slice(0, 160)}`
      } catch (error) {
        return describeFailure(error)
      }
    }
    const snapshot = async (label: string): Promise<void> => {
      const fresh = await api.getRuntime(runtime.name).then((value) => `${new URL(value.connectionInfo?.url ?? 'http://none').host} exp ${value.connectionInfo?.expireTime ?? '-'}`).catch(describeFailure)
      console.log(`[${stamp()}] ${label}: api=${await raw('api')} | kernels=${await raw('api/kernels')} | runtimes.get=${fresh}`)
    }
    console.log(`host: ${new URL((await provider.get()).url).host}`)
    await snapshot('after kernel create')
    let chunks = 0
    const started = Date.now()
    const busy = await jupyter.execute(kernelId, [
      'import sys, time',
      'print("start", flush=True)',
      'for i in range(15):',
      '    sys.stdout.write("\\rtick %d" % i); sys.stdout.flush(); time.sleep(1)',
      'print("\\nend", flush=True)'
    ].join('\n'), { onOutput: () => { chunks += 1 } }, { timeoutMs: 120_000 }).catch(describeFailure)
    console.log(`[${stamp()}] busy cell: ${JSON.stringify(busy)}; chunks ${chunks}; ${Date.now() - started} ms`)
    await snapshot('right after busy cell')
    await new Promise((resolve) => setTimeout(resolve, 10_000))
    await snapshot('10 s later')
    const second = await jupyter.execute(kernelId, 'print("second")', {}, { timeoutMs: 30_000 }).catch(describeFailure)
    console.log(`[${stamp()}] second execute: ${JSON.stringify(second)}`)
    await snapshot('after second execute')
  } finally {
    await api.deleteRuntime(runtime.name)
    console.log(`Deleted ${runtime.name}; remaining runtimes: ${(await api.listRuntimes()).length}`)
  }
}

function buildSpikeJob(resultsDir: string, epochs: number): JobSpec {
  const now = new Date().toISOString()
  return {
    id: randomUUID(),
    name: 'Colab spike',
    createdAt: now,
    updatedAt: now,
    presetId: DEFAULT_PRESET_ID,
    appendPresetToModelFileName: true,
    appendEsrToModelFileName: true,
    saveTrainingImage: false,
    saveTrainingHtml: false,
    copyFinalModelToOutputAudioFolder: false,
    inputAudioPath: readFlag('input') ?? DEFAULT_INPUT,
    inputAudioIsDefault: true,
    outputAudioPath: readFlag('output') ?? DEFAULT_OUTPUT,
    outputRootDir: resultsDir,
    outputRootDirIsDefault: false,
    metadata: { name: 'Colab spike', modeledBy: 'NAM-BOT spike' },
    trainingOverrides: { epochs, latencyMode: 'manual', latencySamples: 0 },
    stopping: { mode: 'fixed', level: 'balanced', maxEpochs: null }
  }
}

function findFile(dir: string, name: string): string | null {
  if (!existsSync(dir)) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isFile() && entry.name === name) return path
    if (entry.isDirectory()) {
      const nested = findFile(path, name)
      if (nested) return nested
    }
  }
  return null
}

// Reads the monitor files and packed_best.json a finished job downloaded.
function summarizeBenchmark(resultsDir: string): Record<string, unknown> {
  const epochsPath = join(resultsDir, 'epoch-times.jsonl')
  const gpuPath = join(resultsDir, 'gpu-samples.csv')
  const bestPath = findFile(resultsDir, 'packed_best.json')
  const epochs = existsSync(epochsPath) ? summarizeEpochTimes(readFileSync(epochsPath, 'utf8')) : null
  // GPU window: from the end of epoch 1 to the last epoch, so startup and export are excluded.
  const gpu = existsSync(gpuPath)
    ? summarizeGpuSamples(readFileSync(gpuPath, 'utf8'), epochs?.firstEpochAt ?? null, epochs?.lastEpochAt ?? null)
    : null
  const best = bestPath ? readPackedBest(readFileSync(bestPath, 'utf8')) : []
  const model = findFile(resultsDir, 'model.nam')
  return { epochs, gpu, bestEsr: best, modelPath: model, modelBytes: model ? statSync(model).size : null }
}

function createTerminalPrinter(terminalLog: string): (chunk: string) => void {
  let lastStatusAt = 0
  return (chunk) => {
    appendFileSync(terminalLog, chunk, 'utf8')
    // Keep the console readable: print complete lines, throttle carriage-return progress.
    for (const line of chunk.split('\n')) {
      const latest = line.split('\r').filter((part) => part.trim().length > 0).pop()
      if (!latest) continue
      if (line.includes('\r') && Date.now() - lastStatusAt < 60_000) continue
      if (/Requirement already satisfied|^\s*Downloading|^Collecting/.test(latest)) continue
      lastStatusAt = Date.now()
      console.log(`  | ${latest.slice(0, 200)}`)
    }
  }
}

async function commandTrain(account: string): Promise<void> {
  const { api } = createContext(account)
  const basePreset = getBuiltInPreset(DEFAULT_PRESET_ID)
  const batchSize = readFlag('batch-size')
  const preset = batchSize
    ? { ...basePreset, values: { ...basePreset.values, batchSize: Number.parseInt(batchSize, 10) } }
    : basePreset
  const epochs = Number.parseInt(readFlag('epochs') ?? String(preset.values.epochs), 10)
  const finishAfter = readFlag('finish-after')
  const accelerator = readFlag('accelerator')
  const runs = Number.parseInt(readFlag('runs') ?? '1', 10)
  const monitorSeconds = Number.parseInt(readFlag('monitor') ?? '0', 10)
  const label = readFlag('label') ?? `${account}${accelerator ? `-${accelerator.toLowerCase()}` : ''}`
  const sessionDir = readFlag('results') ?? join(TOKEN_DIR, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}`)
  mkdirSync(sessionDir, { recursive: true })
  const summaryPath = join(sessionDir, 'session-summary.json')
  const summary: Record<string, unknown> = { account, accelerator, batchSize: preset.values.batchSize, epochs, runsRequested: runs, jobs: [] }
  const jobs: Record<string, unknown>[] = []
  const saveSummary = (): void => {
    summary.jobs = jobs
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8')
  }

  console.log(`[${stamp()}] ${runs} x ${preset.id} (${epochs} epochs, batch ${preset.values.batchSize}) on "${account}" ${accelerator ?? 'cheapest GPU'}; results in ${sessionDir}`)
  const abort = new AbortController()
  process.on('SIGINT', () => {
    console.log(`[${stamp()}] Interrupt requested; stopping remote training (runtime will be deleted)`)
    abort.abort()
  })
  const phaseHooks = (terminalLog: string): RemoteTrainingHooks => ({
    onPhase: (phase, message) => console.log(`[${stamp()}] ${phase}: ${message}`),
    onTerminalData: createTerminalPrinter(terminalLog),
    onEpochProgress: (epoch, esr) => { if (epoch % 20 === 0 || epoch <= 2) console.log(`[${stamp()}] epoch ${epoch} ESR ${esr ?? 'n/a'}`) }
  })

  // Free-tier GPU assignment quota runs out after quick allocations; optionally wait it out by
  // retrying the session open (a refused create allocates nothing).
  const waitMinutes = Number.parseInt(readFlag('wait-for-quota') ?? '0', 10)
  const quotaDeadline = Date.now() + waitMinutes * 60_000
  // --accelerator may list several GPUs ("L4,G4,A100"): each round tries them in order and the
  // first one Colab assigns is used. Refusals are logged so capacity can be reported.
  const candidates = accelerator ? accelerator.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) : [null]
  const refusals: Record<string, unknown>[] = []
  const sessions: Record<string, unknown>[] = []
  summary.refusals = refusals
  summary.sessions = sessions

  const openSession = async (): Promise<RemoteSession | null> => {
    const requestedAt = new Date().toISOString()
    while (true) {
      let fatal: string | null = null
      for (const candidate of candidates) {
        try {
          const opened = await openRemoteSession(api, { accelerator: candidate, signal: abort.signal }, phaseHooks(join(sessionDir, 'setup.log')))
          sessions.push({
            runtimeName: opened.runtime.name,
            spec: opened.spec,
            probe: opened.probe,
            packages: opened.packages,
            timingsMs: opened.timingsMs,
            requestedAt,
            openedAt: opened.openedAt
          })
          summary.openError = null
          saveSummary()
          return opened
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          refusals.push({ at: new Date().toISOString(), accelerator: candidate, error: message })
          saveSummary()
          if (!/quota|NO_RUNTIMES|resource_exhausted/i.test(message)) {
            fatal = message
            break
          }
          console.log(`[${stamp()}] ${candidate ?? 'GPU'} refused: ${message}`)
        }
      }
      if (fatal === null && Date.now() + 15 * 60_000 < quotaDeadline) {
        console.log(`[${stamp()}] no candidate assigned; retrying in 15 minutes`)
        await new Promise((resolve) => setTimeout(resolve, 15 * 60_000))
        continue
      }
      console.log(`[${stamp()}] Could not open a session: ${fatal ?? 'no capacity before the deadline'}`)
      summary.openError = fatal ?? 'no capacity before the deadline'
      saveSummary()
      return null
    }
  }

  // With --reopen-after-loss, a run whose runtime Colab reclaims is retried on a fresh runtime,
  // as NAM-BOT would; the loss and the time to the next assignment are recorded.
  const reopenAfterLoss = process.argv.includes('--reopen-after-loss')
  const maxAttempts = Number.parseInt(readFlag('max-attempts') ?? String(runs + 2), 10)
  let session = await openSession()
  if (session === null) {
    process.exitCode = 1
    return
  }
  let stopReason = 'completed requested runs'
  let completed = 0
  let attempt = 0
  try {
    while (completed < runs && attempt < maxAttempts) {
      attempt += 1
      const index = completed + 1
      const jobDir = join(sessionDir, `run-${index}-attempt-${attempt}`)
      mkdirSync(jobDir, { recursive: true })
      console.log(`[${stamp()}] === run ${index}/${runs} (attempt ${attempt}) on ${session.runtime.name} ===`)
      const job = buildSpikeJob(jobDir, epochs)
      const result = await runJobOnSession(api, session, {
        job,
        preset,
        localResultsDir: jobDir,
        finishAfterEpochs: finishAfter ? Number.parseInt(finishAfter, 10) : undefined,
        monitorIntervalSeconds: monitorSeconds > 0 ? monitorSeconds : undefined,
        keepAttached: !process.argv.includes('--no-keepalive'),
        signal: abort.signal
      }, phaseHooks(join(jobDir, 'terminal.log')))
      const benchmark = summarizeBenchmark(jobDir)
      writeFileSync(join(jobDir, 'benchmark.json'), JSON.stringify({ result, benchmark }, null, 2), 'utf8')
      jobs.push({
        index,
        attempt,
        runtimeName: session.runtime.name,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        exitCode: result.exitCode,
        epochsCompleted: result.epochsCompleted,
        timingsMs: result.timingsMs,
        streaming: result.streaming,
        connectionEvents: result.connectionEvents,
        error: result.error,
        benchmark
      })
      saveSummary()
      console.log(`[${stamp()}] run ${index}: exit ${String(result.exitCode)}, ${result.epochsCompleted} epochs, ${Math.round(result.timingsMs.training / 1000)} s training${result.error ? `, error: ${result.error}` : ''}`)
      if (!result.error && result.exitCode === 0) {
        completed += 1
        continue
      }
      stopReason = `run ${index} failed: ${result.error ?? `exit ${String(result.exitCode)}`}`
      const lost = result.error !== null && /Lost the Colab runtime/.test(result.error)
      if (!(lost && reopenAfterLoss)) break
      const release = await closeRemoteSession(api, session, phaseHooks(join(sessionDir, 'setup.log')))
      sessions[sessions.length - 1] = { ...sessions[sessions.length - 1], lostAt: result.finishedAt, release }
      saveSummary()
      console.log(`[${stamp()}] runtime lost; requesting a new one`)
      const next = await openSession()
      if (next === null) {
        stopReason = `${stopReason}; then no new runtime: ${String(summary.openError)}`
        session = null
        break
      }
      session = next
      stopReason = 'completed requested runs'
    }
    if (completed < runs && attempt >= maxAttempts && stopReason === 'completed requested runs') {
      stopReason = `stopped after ${attempt} attempts`
    }
  } finally {
    if (session !== null) {
      const release = await closeRemoteSession(api, session, phaseHooks(join(sessionDir, 'setup.log')))
      sessions[sessions.length - 1] = { ...sessions[sessions.length - 1], release, releasedAt: new Date().toISOString() }
    }
    summary.completedRuns = completed
    summary.attempts = attempt
    summary.stopReason = stopReason
    saveSummary()
  }

  // Measure how long until Colab assigns a GPU again, with a throwaway runtime deleted at once.
  const probeHours = Number.parseFloat(readFlag('reassign-probe-hours') ?? '0')
  if (probeHours > 0) {
    const probeMinutes = Number.parseFloat(readFlag('reassign-probe-minutes') ?? '20')
    const probeDeadline = Date.now() + probeHours * 60 * 60_000
    const attempts: Record<string, unknown>[] = []
    summary.reassignProbe = { startedAt: new Date().toISOString(), attempts }
    while (Date.now() < probeDeadline) {
      const spec = pickGpuSpec(await api.listRuntimeSpecs(), accelerator)
      const at = new Date().toISOString()
      if (!spec) {
        attempts.push({ at, ok: false, error: 'no eligible GPU spec listed' })
      } else {
        try {
          const runtime = await api.createRuntimeAndWait(spec)
          attempts.push({ at, ok: true, spec })
          await releaseRuntime(api, runtime.name)
          console.log(`[${stamp()}] GPU assignment works again`)
          saveSummary()
          break
        } catch (error) {
          attempts.push({ at, ok: false, error: error instanceof Error ? error.message : String(error) })
          console.log(`[${stamp()}] reassign probe refused: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      saveSummary()
      await new Promise((resolve) => setTimeout(resolve, probeMinutes * 60_000))
    }
  }
  summary.remainingRuntimes = (await api.listRuntimes()).length
  saveSummary()
  console.log(JSON.stringify(summary, null, 2).slice(0, 6000))
}

interface ExperimentVariant {
  name: string
  describe: string
  launcher: 'nam-bot' | 'stock'
  preset: (preset: TrainingPresetFile) => TrainingPresetFile
  job: (job: JobSpec) => JobSpec
}

const keep = <T>(value: T): T => value
const withLearningExpert = (preset: TrainingPresetFile, trainer: Record<string, unknown>): TrainingPresetFile =>
  ({ ...preset, expert: { ...preset.expert, learning: { ...(preset.expert.learning ?? {}), trainer } } })

const EXPERIMENT_VARIANTS: ExperimentVariant[] = [
  { name: 'base', describe: 'NAM-BOT launcher, default A2 packed preset', launcher: 'nam-bot', preset: keep, job: keep },
  { name: 'stock', describe: 'stock nam-full (no NAM-BOT callbacks), same configs', launcher: 'stock', preset: keep, job: keep },
  { name: 'no-mrstft', describe: 'launcher, MRSTFT loss off', launcher: 'nam-bot', preset: (preset) => ({ ...preset, values: { ...preset.values, fitMrstft: false } }), job: keep },
  { name: 'full-only', describe: 'launcher, only the channels_8 ("Full") submodel', launcher: 'nam-bot', preset: keep, job: (job) => ({ ...job, trainingOverrides: { ...job.trainingOverrides, packedSubmodels: [{ submodelIndex: 1 }] } }) },
  { name: 'cudnn-benchmark', describe: 'launcher, Trainer(benchmark=True) for cuDNN tuning', launcher: 'nam-bot', preset: (preset) => withLearningExpert(preset, { benchmark: true }), job: keep },
  { name: 'no-progress-bar', describe: 'launcher, progress bar off', launcher: 'nam-bot', preset: (preset) => withLearningExpert(preset, { enable_progress_bar: false }), job: keep },
  { name: 'batch-64', describe: 'launcher, batch size 64 (changes training; not comparable)', launcher: 'nam-bot', preset: (preset) => ({ ...preset, values: { ...preset.values, batchSize: 64 } }), job: keep }
]

// Several short variants on ONE runtime, to explain per-epoch time without extra allocations.
async function commandExperiments(account: string): Promise<void> {
  const { api } = createContext(account)
  const epochs = Number.parseInt(readFlag('epochs') ?? '20', 10)
  const names = (readFlag('variants') ?? EXPERIMENT_VARIANTS.map((variant) => variant.name).join(',')).split(',')
  const variants = names.map((name) => {
    const variant = EXPERIMENT_VARIANTS.find((entry) => entry.name === name)
    if (!variant) throw new Error(`Unknown variant ${name}`)
    return variant
  })
  const candidates = (readFlag('accelerator') ?? 'L4').split(',')
  const sessionDir = join(TOKEN_DIR, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-experiments`)
  mkdirSync(sessionDir, { recursive: true })
  const summary: Record<string, unknown> = { account, epochs, variants: [] }
  const results: Record<string, unknown>[] = []
  const save = (): void => {
    summary.variants = results
    writeFileSync(join(sessionDir, 'experiments-summary.json'), JSON.stringify(summary, null, 2), 'utf8')
  }
  const hooks = (terminalLog: string): RemoteTrainingHooks => ({
    onPhase: (phase, message) => console.log(`[${stamp()}] ${phase}: ${message}`),
    onTerminalData: createTerminalPrinter(terminalLog)
  })

  // One allocation attempt per candidate, no retry loop.
  let session: RemoteSession | null = null
  for (const candidate of candidates) {
    try {
      session = await openRemoteSession(api, { accelerator: candidate }, hooks(join(sessionDir, 'setup.log')))
      break
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.log(`[${stamp()}] ${candidate} refused: ${message}`)
      summary[`refused-${candidate}`] = message
    }
  }
  if (!session) {
    save()
    process.exitCode = 1
    return
  }
  summary.session = { runtimeName: session.runtime.name, spec: session.spec, probe: session.probe, timingsMs: session.timingsMs }
  save()
  try {
    for (const variant of variants) {
      const jobDir = join(sessionDir, variant.name)
      mkdirSync(jobDir, { recursive: true })
      console.log(`[${stamp()}] === ${variant.name}: ${variant.describe} ===`)
      const basePreset = getBuiltInPreset(DEFAULT_PRESET_ID)
      const result = await runJobOnSession(api, session, {
        job: variant.job(buildSpikeJob(jobDir, epochs)),
        preset: variant.preset(basePreset),
        localResultsDir: jobDir,
        monitorIntervalSeconds: 2,
        launcher: variant.launcher
      }, hooks(join(jobDir, 'terminal.log')))
      const logPath = join(jobDir, 'train.log')
      const rates = existsSync(logPath) ? summarizeProgressRates(readFileSync(logPath, 'utf8')) : null
      const benchmark = summarizeBenchmark(jobDir)
      results.push({ name: variant.name, describe: variant.describe, exitCode: result.exitCode, error: result.error, trainingSeconds: Math.round(result.timingsMs.training / 100) / 10, rates, benchmark })
      save()
      console.log(`[${stamp()}] ${variant.name}: ${JSON.stringify({ exit: result.exitCode, trainingSeconds: result.timingsMs.training / 1000, rates })}`)
      if (result.error) break
    }
  } finally {
    summary.release = await closeRemoteSession(api, session, hooks(join(sessionDir, 'setup.log')))
    save()
  }
  console.log(JSON.stringify(results.map((entry) => ({ name: entry.name, trainingSeconds: entry.trainingSeconds, rates: entry.rates })), null, 2))
}

async function main(): Promise<void> {
  const command = process.argv[2]
  const account = readFlag('account') ?? 'main'
  switch (command) {
    case 'auth':
      return await commandAuth(account)
    case 'info':
      return await commandInfo(account)
    case 'train':
      return await commandTrain(account)
    case 'cleanup':
      return await commandCleanup(account)
    case 'experiments':
      return await commandExperiments(account)
    case 'assign-test':
      return await commandAssignTest(account)
    case 'usage':
      return await commandUsage(account)
    case 'probe-ws':
      return await commandProbeWs(account)
    default:
      console.log('Commands: auth | info | train | cleanup  (with --account <label>)')
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
