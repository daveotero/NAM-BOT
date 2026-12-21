// Time limits for every HTTP request the Colab code makes. A connection that stalls (accepted
// but never answered, or cut off in the middle of a body) would otherwise hang for minutes on
// Node's own defaults and hold up whatever waits for it: a cancel, a quit, the next job.

/** A request that got no complete answer in time. Counts as a network problem, like a dropped connection. */
export class NetworkTimeoutError extends Error {
  readonly code = 'ETIMEDOUT'

  constructor(what: string, readonly timeoutMs: number) {
    super(`${what} got no answer within ${Math.round(timeoutMs / 1000)} seconds`)
    this.name = 'NetworkTimeoutError'
  }
}

export interface BufferedResponse {
  status: number
  ok: boolean
  bytes: Buffer
}

/**
 * Runs one request, including reading its body, under a time limit. `run` gets a signal to
 * pass to fetch; when the limit passes the request is aborted and the promise rejects with
 * NetworkTimeoutError.
 */
export async function withTimeout<T>(what: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | null = null
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new NetworkTimeoutError(what, timeoutMs)
      reject(error)
      controller.abort(error)
    }, timeoutMs)
  })
  const pending = run(controller.signal)
  // After a timeout the aborted request rejects too; that second rejection has no listener.
  pending.catch(() => undefined)
  try {
    return await Promise.race([pending, timedOut])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** fetch with a time limit that also covers the body, which is returned fully read. */
export async function fetchBuffered(url: string, init: RequestInit | undefined, timeoutMs: number, what: string): Promise<BufferedResponse> {
  return await withTimeout(what, timeoutMs, async (signal) => {
    const response = await fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal })
    return { status: response.status, ok: response.ok, bytes: Buffer.from(await response.arrayBuffer()) }
  })
}

/** Limits of the Colab REST API and Google's token endpoints: small JSON either way. */
export const COLAB_API_TIMEOUT_MS = 30_000
export const OAUTH_TOKEN_TIMEOUT_MS = 30_000
export const OAUTH_REVOKE_TIMEOUT_MS = 15_000

/** Limits for requests to the Jupyter server on a runtime, by what the request carries. */
export interface TransportTimeouts {
  /** Kernel state, interrupt, delete: tiny answers a cancel waits for. */
  controlMs: number
  /** Starting a kernel takes the runtime a moment. */
  createKernelMs: number
  /** Folder listings, file metadata, small JSON uploads. */
  contentsMs: number
  /** Reading the training log and side files from an offset. */
  readMs: number
  /** One 16 MB piece of a capture file. */
  uploadChunkMs: number
  /** One result file or checkpoint. */
  downloadMs: number
  /** Opening a kernel websocket for a cell. The cell itself may run for as long as it needs. */
  socketOpenMs: number
}

export const DEFAULT_TRANSPORT_TIMEOUTS: TransportTimeouts = {
  controlMs: 15_000,
  createKernelMs: 30_000,
  contentsMs: 30_000,
  readMs: 60_000,
  uploadChunkMs: 5 * 60_000,
  downloadMs: 10 * 60_000,
  socketOpenMs: 30_000
}
