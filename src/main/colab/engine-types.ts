// Seams between the Colab session engine and the outside world. The engine only talks to
// these interfaces, so tests can drive it with a fake Colab, a fake transport and a fake clock.
import type { ColabOperation, ColabRuntime, ColabRuntimeSpec, ColabRuntimeSpecKey, CreateRuntimeOptions } from './colab-api'
import type { ContentsEntry, ExecuteResult } from './jupyter-transport'

export interface Clock {
  now(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const systemClock: Clock = {
  now: (): number => Date.now(),
  setTimeout: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
  clearTimeout: (handle: unknown): void => {
    if (isNodeTimeout(handle)) {
      clearTimeout(handle)
    }
  }
}

function isNodeTimeout(handle: unknown): handle is NodeJS.Timeout {
  return typeof handle === 'object' && handle !== null && 'hasRef' in handle
}

export class CanceledError extends Error {
  constructor(message = 'Canceled') {
    super(message)
    this.name = 'AbortError'
  }
}

export function isCanceled(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** Resolves after ms on the given clock; rejects with CanceledError as soon as the signal aborts. */
export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CanceledError())
      return
    }
    const onAbort = (): void => {
      clock.clearTimeout(handle)
      reject(new CanceledError())
    }
    const handle = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** The part of ColabApiClient the engine uses. */
export interface ColabApi {
  getSubscriptionTier(): Promise<string>
  listRuntimeSpecs(): Promise<ColabRuntimeSpec[]>
  listRuntimes(): Promise<ColabRuntime[]>
  /** Rejects with ColabApiError (status 404) when the runtime no longer exists. */
  getRuntime(name: string): Promise<ColabRuntime>
  getOperation(name: string): Promise<ColabOperation>
  /** Succeeds when the runtime is already gone. */
  deleteRuntime(name: string): Promise<void>
  createRuntimeAndWait(
    spec: ColabRuntimeSpecKey,
    options?: CreateRuntimeOptions
  ): Promise<ColabRuntime>
}

export type HoldEventKind = 'connected' | 'closed' | 'failed'

/** The part of JupyterRuntimeClient the engine uses. Remote paths have no leading slash. */
export interface RuntimeTransport {
  waitForServer(timeoutMs?: number): Promise<void>
  makeDirectories(path: string): Promise<void>
  uploadText(remotePath: string, text: string): Promise<void>
  uploadFile(localPath: string, remotePath: string, onProgress?: (sentBytes: number, totalBytes: number) => void, signal?: AbortSignal): Promise<void>
  stat(remotePath: string): Promise<ContentsEntry | null>
  listDirectory(remotePath: string): Promise<ContentsEntry[]>
  downloadFile(remotePath: string, localPath: string): Promise<number>
  /** Bytes from offset onward; null when the file does not exist. */
  readFrom(remotePath: string, offset: number): Promise<Buffer | null>
  createKernel(): Promise<string>
  /** 'busy' | 'idle' | 'starting' ...; null when the kernel is unknown to the server. */
  getKernelState(kernelId: string): Promise<string | null>
  interruptKernel(kernelId: string): Promise<void>
  deleteKernel(kernelId: string): Promise<void>
  /** Keeps a passive kernel websocket attached, reconnecting after drops, until the signal aborts. */
  holdConnection(
    kernelId: string,
    signal: AbortSignal,
    onEvent?: (message: string, kind?: HoldEventKind) => void
  ): Promise<{ connects: number; drops: number }>
  execute(
    kernelId: string,
    code: string,
    hooks: { onOutput?: (text: string, stream: string) => void; onOpen?: () => void },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<ExecuteResult>
}

export type TransportFactory = (runtime: ColabRuntime) => RuntimeTransport
