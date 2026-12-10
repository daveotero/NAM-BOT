// Runs NAM-BOT training jobs on a Colab GPU runtime. A session (one runtime, one kernel,
// NAM installed once) can run several jobs back to back; the runtime is always released.
import { randomUUID } from 'crypto'
import { mkdirSync } from 'fs'
import { basename, join } from 'path'
import log from 'electron-log/main'
import { normalizeStoppingPolicyForTraining } from '../../shared/convergence'
import { buildTrainingMetricsScript, TRAINING_METRICS_FILENAME } from '../backend/training-metrics-script'
import { resolveJobConfigs } from '../config/configBuilder'
import { JobSpec, TrainingPresetFile } from '../types/jobs'
import { ColabApiClient, ColabApiError, ColabRuntime, ColabRuntimeSpecKey, createRuntimeId, pickGpuSpec } from './colab-api'
import { JupyterRuntimeClient, KernelConnectionLostError, RuntimeConnectionProvider } from './jupyter-transport'
import {
  buildInstallCell,
  buildMonitorScript,
  buildProbeCell,
  buildStartMonitorCell,
  buildStockLauncherScript,
  buildTrainingCell,
  parsePrefixedJson,
  REMOTE_INSTALL_PREFIX,
  REMOTE_PROBE_PREFIX,
  TrainingCellArgs
} from './remote-scripts'

export type RemotePhase =
  | 'allocating'
  | 'connecting'
  | 'installing'
  | 'uploading'
  | 'training'
  | 'downloading'
  | 'releasing'

export interface RemoteTrainingHooks {
  onPhase: (phase: RemotePhase, message: string) => void
  onTerminalData: (chunk: string) => void
  onEpochProgress?: (epoch: number, esr: number | null) => void
}

export interface RemoteSessionOptions {
  spec?: ColabRuntimeSpecKey
  accelerator?: string | null
  namPackageSpec?: string
  signal?: AbortSignal
}

export interface RemoteSession {
  runtime: ColabRuntime
  spec: ColabRuntimeSpecKey
  jupyter: JupyterRuntimeClient
  kernelId: string
  probe: Record<string, unknown> | null
  packages: Record<string, unknown> | null
  timingsMs: { allocate: number; serverReady: number; install: number }
  openedAt: string
}

export interface RemoteJobRequest {
  job: JobSpec
  preset: TrainingPresetFile
  localResultsDir: string
  noPlots?: boolean
  // Debug aid: ask the launcher to finish through training-controls after this many epochs.
  finishAfterEpochs?: number
  // Benchmark aid: sample nvidia-smi and timestamp epochs in a side process.
  monitorIntervalSeconds?: number
  trainingTimeoutMs?: number
  // Keep a passive kernel websocket attached for the whole run (default true).
  keepAttached?: boolean
  // Benchmark aid: 'stock' runs plain nam-full without NAM-BOT's callbacks.
  launcher?: 'nam-bot' | 'stock'
  signal?: AbortSignal
}

export interface DownloadedFile {
  remotePath: string
  localPath: string
  bytes: number
}

export interface StreamingStats {
  websocketChunks: number
  reconnects: number
  logTailBytes: number
  keepaliveConnects: number
  keepaliveDrops: number
}

export interface RemoteJobResult {
  exitCode: number | null
  epochsCompleted: number
  lastEsr: number | null
  streaming: StreamingStats
  connectionEvents: Array<{ at: string; message: string }>
  timingsMs: { upload: number; training: number; download: number }
  startedAt: string
  finishedAt: string
  downloads: DownloadedFile[]
  error: string | null
}

export interface RemoteTrainingRequest extends RemoteJobRequest, RemoteSessionOptions {
  signal?: AbortSignal
}

export interface RemoteTrainingResult {
  runtimeName: string
  spec: ColabRuntimeSpecKey | null
  probe: Record<string, unknown> | null
  packages: Record<string, unknown> | null
  exitCode: number | null
  epochsCompleted: number
  lastEsr: number | null
  streaming: StreamingStats
  timingsMs: { allocate: number; serverReady: number; install: number; upload: number; training: number; download: number; total: number }
  downloads: DownloadedFile[]
  runtimeDeleted: boolean
  runtimesRemaining: number
  error: string | null
}

const REMOTE_ROOT = 'content/nam-bot'
const DOWNLOAD_EXTENSIONS = ['.nam', '.png', '.json', '.jsonl', '.log', '.txt', '.csv']

function elapsedSince(start: number): number {
  return Date.now() - start
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function parseEsrHistoryTail(text: string): { epoch: number; esr: number | null } | null {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record: unknown = JSON.parse(lines[index])
      if (typeof record === 'object' && record !== null && 'epoch' in record && typeof record.epoch === 'number') {
        const models = 'models' in record && Array.isArray(record.models) ? record.models : []
        const first: unknown = models[0]
        const esr = typeof first === 'object' && first !== null && 'esr' in first && typeof first.esr === 'number' ? first.esr : null
        return { epoch: record.epoch, esr }
      }
    } catch {
      // Ignore a partially written trailing line.
    }
  }
  return null
}

export function buildRemoteLearningConfig(learningConfig: Record<string, unknown>): Record<string, unknown> {
  const source = learningConfig.trainer
  const trainer: Record<string, unknown> = typeof source === 'object' && source !== null && !Array.isArray(source)
    ? Object.fromEntries(Object.entries(source))
    : {}
  // The runtime is created with a GPU spec, mirroring prepareLearningConfigForRuntime's CUDA choice.
  if (!('accelerator' in trainer) || trainer.accelerator === 'auto') {
    trainer.accelerator = 'gpu'
  }
  if (!('devices' in trainer)) {
    trainer.devices = 1
  }
  return { ...learningConfig, trainer }
}

export async function releaseRuntime(api: ColabApiClient, runtimeName: string): Promise<{ deleted: boolean; remaining: number }> {
  let deleted = false
  for (let attempt = 0; attempt < 3 && !deleted; attempt += 1) {
    try {
      // allowMissing=true makes this safe when creation was refused or the VM was reclaimed.
      await api.deleteRuntime(runtimeName)
      deleted = true
    } catch (error) {
      log.warn('Runtime delete failed, retrying:', error)
      await sleep(5_000)
    }
  }
  let remaining = -1
  try {
    remaining = (await api.listRuntimes()).length
  } catch (error) {
    log.warn('Could not list runtimes after delete:', error)
  }
  return { deleted, remaining }
}

// Allocates a runtime, starts a kernel and installs NAM. Deletes the runtime itself on failure.
export async function openRemoteSession(
  api: ColabApiClient,
  options: RemoteSessionOptions,
  hooks: RemoteTrainingHooks
): Promise<RemoteSession> {
  const spec = options.spec ?? pickGpuSpec(await api.listRuntimeSpecs(), options.accelerator)
  if (!spec) {
    throw new Error(options.accelerator
      ? `This Google account is not eligible for a Colab ${options.accelerator} runtime right now`
      : 'This Google account is not eligible for any Colab GPU runtime right now')
  }
  const runtimeId = createRuntimeId()
  const timings = { allocate: 0, serverReady: 0, install: 0 }
  let runtime: ColabRuntime | null = null
  try {
    hooks.onPhase('allocating', `Requesting a Colab ${spec.accelerator} runtime (${spec.shape})`)
    const allocateStart = Date.now()
    runtime = await api.createRuntimeAndWait(spec, { runtimeId, onStatus: (message) => hooks.onPhase('allocating', message) })
    timings.allocate = elapsedSince(allocateStart)
    if (!runtime.connectionInfo) {
      throw new Error('Colab runtime has no connection info')
    }
    options.signal?.throwIfAborted()

    hooks.onPhase('connecting', `Runtime ${runtime.name} assigned; waiting for its Jupyter server`)
    const serverStart = Date.now()
    const jupyter = new JupyterRuntimeClient(new RuntimeConnectionProvider(api, runtime.name, runtime.connectionInfo))
    await jupyter.waitForServer()
    const kernelId = await jupyter.createKernel()
    timings.serverReady = elapsedSince(serverStart)

    let probeOutput = ''
    await jupyter.execute(kernelId, buildProbeCell(), { onOutput: (text) => { probeOutput += text } }, { timeoutMs: 120_000 })
    const probe = parsePrefixedJson(probeOutput, REMOTE_PROBE_PREFIX)
    hooks.onPhase('connecting', `Runtime probe: ${JSON.stringify(probe)}`)

    hooks.onPhase('installing', `Installing ${options.namPackageSpec ?? 'neural-amp-modeler'}`)
    const installStart = Date.now()
    let installOutput = ''
    const install = await jupyter.execute(kernelId, buildInstallCell(options.namPackageSpec), {
      onOutput: (text) => {
        installOutput += text
        hooks.onTerminalData(text)
      }
    }, { timeoutMs: 20 * 60_000, signal: options.signal })
    const packages = parsePrefixedJson(installOutput, REMOTE_INSTALL_PREFIX)
    if (install.status !== 'ok') {
      throw new Error(`Remote install failed: ${install.ename ?? ''} ${install.evalue ?? ''}`.trim())
    }
    timings.install = elapsedSince(installStart)
    return { runtime, spec, jupyter, kernelId, probe, packages, timingsMs: timings, openedAt: new Date().toISOString() }
  } catch (error) {
    const runtimeName = runtime?.name ?? `runtimes/${runtimeId}`
    // A refused create (quota, capacity) allocated nothing, but delete by name in case it timed out mid-way.
    if (!(error instanceof ColabApiError) || runtime) {
      hooks.onPhase('releasing', `Deleting runtime ${runtimeName} after a setup failure`)
    }
    await releaseRuntime(api, runtimeName)
    throw error
  }
}

export async function closeRemoteSession(api: ColabApiClient, session: RemoteSession, hooks: RemoteTrainingHooks): Promise<{ deleted: boolean; remaining: number }> {
  hooks.onPhase('releasing', `Deleting runtime ${session.runtime.name}`)
  await session.jupyter.deleteKernel(session.kernelId).catch((error: unknown) => log.warn('Kernel delete failed:', error))
  return await releaseRuntime(api, session.runtime.name)
}

// Uploads one job, trains it with NAM-BOT's launcher in a busy kernel cell, downloads the results.
export async function runJobOnSession(
  api: ColabApiClient,
  session: RemoteSession,
  request: RemoteJobRequest,
  hooks: RemoteTrainingHooks
): Promise<RemoteJobResult> {
  const { jupyter, kernelId } = session
  const startedAt = new Date().toISOString()
  const timings = { upload: 0, training: 0, download: 0 }
  const streaming: StreamingStats = { websocketChunks: 0, reconnects: 0, logTailBytes: 0, keepaliveConnects: 0, keepaliveDrops: 0 }
  const connectionEvents: Array<{ at: string; message: string }> = []
  const downloads: DownloadedFile[] = []
  let exitCode: number | null = null
  let epochsCompleted = 0
  let lastEsr: number | null = null
  let errorMessage: string | null = null

  const jobDir = `${REMOTE_ROOT}/${request.job.id}`
  const absolute = (path: string): string => `/${path}`
  const remote = {
    workspace: jobDir,
    data: `${jobDir}/data`,
    outputs: `${jobDir}/outputs`,
    input: `${jobDir}/data/input-${basename(request.job.inputAudioPath).replace(/[^A-Za-z0-9._-]/g, '_')}`,
    output: `${jobDir}/data/output-${basename(request.job.outputAudioPath).replace(/[^A-Za-z0-9._-]/g, '_')}`,
    log: `${jobDir}/train.log`,
    exitCode: `${jobDir}/exit-code.txt`
  }

  try {
    hooks.onPhase('uploading', 'Uploading capture audio and training configuration')
    const uploadStart = Date.now()
    await jupyter.makeDirectories(remote.data)
    await jupyter.makeDirectories(remote.outputs)
    for (const [localPath, remotePath] of [[request.job.inputAudioPath, remote.input], [request.job.outputAudioPath, remote.output]]) {
      await jupyter.uploadFile(localPath, remotePath, (sent, total) => {
        hooks.onPhase('uploading', `${basename(localPath)}: ${Math.round((sent / total) * 100)}%`)
      })
    }

    const remoteJob: JobSpec = { ...request.job, inputAudioPath: absolute(remote.input), outputAudioPath: absolute(remote.output), outputRootDir: absolute(remote.outputs) }
    const configs = resolveJobConfigs(remoteJob, request.preset)
    const learningConfig = buildRemoteLearningConfig(configs.learningConfig)
    const cellArgs: TrainingCellArgs = {
      workspaceDir: absolute(remote.workspace),
      launcherPath: absolute(`${remote.workspace}/train-with-metrics.py`),
      dataConfigPath: absolute(`${remote.workspace}/data.json`),
      modelConfigPath: absolute(`${remote.workspace}/model.json`),
      learningConfigPath: absolute(`${remote.workspace}/learning.json`),
      outputRootDir: absolute(remote.outputs),
      noShow: true,
      noPlots: request.noPlots ?? false,
      logPath: absolute(remote.log),
      exitCodePath: absolute(remote.exitCode)
    }
    await jupyter.uploadText(`${remote.workspace}/data.json`, JSON.stringify(configs.dataConfig, null, 2))
    await jupyter.uploadText(`${remote.workspace}/model.json`, JSON.stringify(configs.modelConfig, null, 2))
    await jupyter.uploadText(`${remote.workspace}/learning.json`, JSON.stringify(learningConfig, null, 2))
    await jupyter.uploadText(`${remote.workspace}/stopping-policy.json`, JSON.stringify(normalizeStoppingPolicyForTraining(request.job.stopping)))
    await jupyter.uploadText(`${remote.workspace}/train-with-metrics.py`,
      request.launcher === 'stock' ? buildStockLauncherScript() : buildTrainingMetricsScript())
    timings.upload = elapsedSince(uploadStart)

    if (request.monitorIntervalSeconds) {
      await jupyter.uploadText(`${remote.workspace}/benchmark-monitor.py`, buildMonitorScript())
      await jupyter.execute(kernelId, buildStartMonitorCell({
        monitorPath: absolute(`${remote.workspace}/benchmark-monitor.py`),
        esrPath: absolute(`${remote.workspace}/${TRAINING_METRICS_FILENAME}`),
        gpuPath: absolute(`${remote.workspace}/gpu-samples.csv`),
        epochsPath: absolute(`${remote.workspace}/epoch-times.jsonl`),
        stopPath: absolute(remote.exitCode),
        intervalSeconds: request.monitorIntervalSeconds
      }), {}, { timeoutMs: 60_000 })
    }

    hooks.onPhase('training', 'Starting nam-full through NAM-BOT\'s launcher')
    const trainingStart = Date.now()
    const trainingDeadline = trainingStart + (request.trainingTimeoutMs ?? 4 * 60 * 60_000)
    let trainingDone = false
    let finishRequested = false
    let receivedText = ''

    const esrPoller = (async (): Promise<void> => {
      let esrOffset = 0
      let esrText = ''
      while (!trainingDone) {
        await sleep(15_000)
        try {
          const bytes = await jupyter.readFrom(`${remote.workspace}/${TRAINING_METRICS_FILENAME}`, esrOffset)
          if (bytes && bytes.length > 0) {
            esrOffset += bytes.length
            esrText += bytes.toString('utf8')
            const tail = parseEsrHistoryTail(esrText)
            if (tail && tail.epoch !== epochsCompleted) {
              epochsCompleted = tail.epoch
              lastEsr = tail.esr
              hooks.onEpochProgress?.(tail.epoch, tail.esr)
            }
          }
          if (request.finishAfterEpochs && !finishRequested && epochsCompleted >= request.finishAfterEpochs) {
            finishRequested = true
            await jupyter.makeDirectories(`${remote.workspace}/training-controls`)
            await jupyter.uploadText(`${remote.workspace}/training-controls/request.json`, JSON.stringify({
              id: randomUUID(), action: 'finish', expiresAt: Date.now() / 1000 + 120
            }))
            hooks.onPhase('training', `Sent "finish" through training-controls after epoch ${epochsCompleted}`)
          }
        } catch (error) {
          log.warn('ESR history poll failed:', error)
        }
      }
    })()

    // Fallback when the websocket drops: tail the log over HTTP until the exit code appears,
    // and give up if the runtime itself is gone (reclaimed free-tier VM, deleted runtime).
    const followLogUntilExit = async (): Promise<void> => {
      let offset = Buffer.byteLength(receivedText, 'utf8')
      let failures = 0
      while (Date.now() < trainingDeadline) {
        try {
          const bytes = await jupyter.readFrom(remote.log, offset)
          if (bytes && bytes.length > 0) {
            offset += bytes.length
            streaming.logTailBytes += bytes.length
            hooks.onTerminalData(bytes.toString('utf8'))
          }
          const exitText = await jupyter.readFrom(remote.exitCode, 0)
          if (exitText !== null && exitText.length > 0) {
            exitCode = Number.parseInt(exitText.toString('utf8'), 10)
            return
          }
          const state = await jupyter.getKernelState(kernelId)
          failures = state === null ? failures + 1 : 0
        } catch (error) {
          failures += 1
          log.warn('Remote log follow failed:', errorText(error))
        }
        if (failures >= 6) {
          const stillAssigned = await api.getRuntime(session.runtime.name).then(() => true).catch(() => false)
          throw new Error(`Lost the Colab runtime during training (kernel unreachable for ~30 s; runtime ${stillAssigned ? 'still listed' : 'no longer assigned'})`)
        }
        await sleep(5_000)
      }
      throw new Error('Remote training exceeded its time limit')
    }

    const keepaliveAbort = new AbortController()
    const keepalive = request.keepAttached === false
      ? Promise.resolve({ connects: 0, drops: 0 })
      : jupyter.holdConnection(kernelId, keepaliveAbort.signal, (message) => {
          connectionEvents.push({ at: new Date().toISOString(), message })
          hooks.onPhase('training', message)
        })

    try {
      const result = await jupyter.execute(kernelId, buildTrainingCell(cellArgs), {
        onOutput: (text) => {
          streaming.websocketChunks += 1
          receivedText += text
          hooks.onTerminalData(text)
        }
      }, { signal: request.signal, timeoutMs: request.trainingTimeoutMs ?? 4 * 60 * 60_000 })
      const exitText = await jupyter.readFrom(remote.exitCode, 0)
      exitCode = exitText ? Number.parseInt(exitText.toString('utf8'), 10) : (result.status === 'ok' ? 0 : null)
      if (result.status !== 'ok') {
        hooks.onTerminalData(`\nRemote cell error: ${result.ename ?? ''}: ${result.evalue ?? ''}\n`)
      }
    } catch (error) {
      if (!(error instanceof KernelConnectionLostError)) {
        throw error
      }
      streaming.reconnects += 1
      connectionEvents.push({ at: new Date().toISOString(), message: `main websocket lost: ${error.message}` })
      hooks.onPhase('training', `${error.message}; following the remote log over HTTP instead`)
      await followLogUntilExit()
    } finally {
      trainingDone = true
      keepaliveAbort.abort()
    }
    const keepaliveStats = await keepalive
    streaming.keepaliveConnects = keepaliveStats.connects
    streaming.keepaliveDrops = keepaliveStats.drops
    await esrPoller
    timings.training = elapsedSince(trainingStart)

    const esrAll = await jupyter.readFrom(`${remote.workspace}/${TRAINING_METRICS_FILENAME}`, 0)
    const finalTail = esrAll ? parseEsrHistoryTail(esrAll.toString('utf8')) : null
    if (finalTail) {
      epochsCompleted = finalTail.epoch
      lastEsr = finalTail.esr
    }

    hooks.onPhase('downloading', 'Downloading model, plots and training records')
    const downloadStart = Date.now()
    mkdirSync(request.localResultsDir, { recursive: true })
    const fetchTree = async (dir: string, localDir: string, depth: number): Promise<void> => {
      for (const entry of await jupyter.listDirectory(dir)) {
        if (entry.type === 'directory') {
          if (depth < 3 && entry.name !== 'checkpoints' && entry.name !== 'lightning_logs' && entry.name !== 'data') {
            const nextLocal = join(localDir, entry.name)
            mkdirSync(nextLocal, { recursive: true })
            await fetchTree(entry.path, nextLocal, depth + 1)
          }
          continue
        }
        if (!DOWNLOAD_EXTENSIONS.some((extension) => entry.name.toLowerCase().endsWith(extension))) {
          continue
        }
        const localPath = join(localDir, entry.name)
        const bytes = await jupyter.downloadFile(entry.path, localPath)
        downloads.push({ remotePath: entry.path, localPath, bytes })
      }
    }
    await fetchTree(remote.workspace, request.localResultsDir, 0)
    timings.download = elapsedSince(downloadStart)
  } catch (error) {
    errorMessage = errorText(error)
    log.error('Remote Colab job failed:', errorMessage)
  }

  return {
    exitCode,
    epochsCompleted,
    lastEsr,
    streaming,
    connectionEvents,
    timingsMs: timings,
    startedAt,
    finishedAt: new Date().toISOString(),
    downloads,
    error: errorMessage
  }
}

// One job on a fresh runtime; the runtime is deleted afterwards whatever happens.
export async function runRemoteTraining(
  api: ColabApiClient,
  request: RemoteTrainingRequest,
  hooks: RemoteTrainingHooks
): Promise<RemoteTrainingResult> {
  const startedAt = Date.now()
  let session: RemoteSession | null = null
  let job: RemoteJobResult | null = null
  let release = { deleted: false, remaining: -1 }
  let errorMessage: string | null = null
  try {
    session = await openRemoteSession(api, request, hooks)
    job = await runJobOnSession(api, session, request, hooks)
    errorMessage = job.error
  } catch (error) {
    errorMessage = errorText(error)
    log.error('Remote Colab training failed:', errorMessage)
  } finally {
    if (session) {
      release = await closeRemoteSession(api, session, hooks)
    }
  }
  return {
    runtimeName: session?.runtime.name ?? '',
    spec: session?.spec ?? null,
    probe: session?.probe ?? null,
    packages: session?.packages ?? null,
    exitCode: job?.exitCode ?? null,
    epochsCompleted: job?.epochsCompleted ?? 0,
    lastEsr: job?.lastEsr ?? null,
    streaming: job?.streaming ?? { websocketChunks: 0, reconnects: 0, logTailBytes: 0, keepaliveConnects: 0, keepaliveDrops: 0 },
    timingsMs: {
      allocate: session?.timingsMs.allocate ?? 0,
      serverReady: session?.timingsMs.serverReady ?? 0,
      install: session?.timingsMs.install ?? 0,
      upload: job?.timingsMs.upload ?? 0,
      training: job?.timingsMs.training ?? 0,
      download: job?.timingsMs.download ?? 0,
      total: elapsedSince(startedAt)
    },
    downloads: job?.downloads ?? [],
    runtimeDeleted: session ? release.deleted : false,
    runtimesRemaining: release.remaining,
    error: errorMessage
  }
}
