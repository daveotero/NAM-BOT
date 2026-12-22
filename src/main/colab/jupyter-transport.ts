// Jupyter server access through the Colab runtime proxy: contents API for files,
// kernels REST + the legacy JSON websocket protocol for streamed execution.
import { randomUUID } from 'crypto'
import { closeSync, openSync, readSync, statSync, writeFileSync } from 'fs'
import log from 'electron-log/main'
import { ColabApiClient, ColabConnectionInfo } from './colab-api'
import { BufferedResponse, DEFAULT_TRANSPORT_TIMEOUTS, fetchBuffered, NetworkTimeoutError, TransportTimeouts } from './network'
import { createUpgradeWebSocket } from './websocket-client'

const PROXY_TOKEN_HEADER = 'X-Colab-Runtime-Proxy-Token'
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
export const UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function encodeContentsPath(path: string): string {
  return path.split('/').filter((segment) => segment.length > 0).map(encodeURIComponent).join('/')
}

export function planUploadChunks(totalBytes: number, chunkBytes = UPLOAD_CHUNK_BYTES): Array<{ start: number; end: number; chunk: number | null }> {
  if (totalBytes <= chunkBytes) {
    return [{ start: 0, end: totalBytes, chunk: null }]
  }
  const plan: Array<{ start: number; end: number; chunk: number | null }> = []
  for (let start = 0, index = 1; start < totalBytes; start += chunkBytes, index += 1) {
    const end = Math.min(totalBytes, start + chunkBytes)
    plan.push({ start, end, chunk: end >= totalBytes ? -1 : index })
  }
  return plan
}

// Keeps a fresh proxy token: runtimes.get re-issues it shortly before it expires.
export class RuntimeConnectionProvider {
  private current: ColabConnectionInfo
  private refreshing: Promise<ColabConnectionInfo> | null = null

  constructor(private readonly api: ColabApiClient, private readonly runtimeName: string, initial: ColabConnectionInfo) {
    this.current = initial
  }

  async get(forceRefresh = false): Promise<ColabConnectionInfo> {
    const expiresAt = Date.parse(this.current.expireTime)
    if (!forceRefresh && Number.isFinite(expiresAt) && expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
      return this.current
    }
    if (!this.refreshing) {
      this.refreshing = this.api.getRuntime(this.runtimeName)
        .then((runtime) => {
          if (!runtime.connectionInfo) {
            throw new Error('Colab runtime no longer reports connection info')
          }
          this.current = runtime.connectionInfo
          log.info('Refreshed Colab runtime proxy token', { expireTime: runtime.connectionInfo.expireTime })
          return this.current
        })
        .finally(() => {
          this.refreshing = null
        })
    }
    return await this.refreshing
  }
}

export interface ContentsEntry {
  name: string
  path: string
  type: 'file' | 'directory' | 'notebook'
  size: number | null
}

export interface HeaderWebSocketEvent {
  data?: unknown
  code?: number
  reason?: string
  message?: string
}

export interface HeaderWebSocket {
  readonly readyState: number
  send(data: string): void
  close(): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: HeaderWebSocketEvent) => void): void
}

export type HeaderWebSocketFactory = (url: string, headers: Record<string, string>) => HeaderWebSocket

// The factory is createUpgradeWebSocket (websocket-client.ts). Node's built-in (undici)
// WebSocket also accepts request headers, but in the spike it dropped Colab kernel channels
// with close 1006 (an internal TypeError) right after the first output frames.

export type KernelEvent =
  | { kind: 'stream'; name: string; text: string }
  | { kind: 'error'; ename: string; evalue: string; traceback: string[] }
  | { kind: 'status'; state: string }
  | { kind: 'reply'; status: string }
  | { kind: 'display'; text: string }
  | { kind: 'ignored' }

export function interpretKernelMessage(raw: string, parentMsgId: string): KernelEvent {
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return { kind: 'ignored' }
  }
  if (!isRecord(message) || !isRecord(message.parent_header) || message.parent_header.msg_id !== parentMsgId) {
    return { kind: 'ignored' }
  }
  const header = isRecord(message.header) ? message.header : {}
  const content = isRecord(message.content) ? message.content : {}
  switch (header.msg_type) {
    case 'stream':
      return { kind: 'stream', name: String(content.name ?? 'stdout'), text: String(content.text ?? '') }
    case 'error':
      return {
        kind: 'error',
        ename: String(content.ename ?? 'Error'),
        evalue: String(content.evalue ?? ''),
        traceback: Array.isArray(content.traceback) ? content.traceback.map(String) : []
      }
    case 'status':
      return { kind: 'status', state: String(content.execution_state ?? '') }
    case 'execute_reply':
      return { kind: 'reply', status: String(content.status ?? 'ok') }
    case 'execute_result':
    case 'display_data': {
      const data = isRecord(content.data) ? content.data : {}
      return { kind: 'display', text: String(data['text/plain'] ?? '') }
    }
    default:
      return { kind: 'ignored' }
  }
}

export function buildExecuteRequest(code: string, msgId: string, sessionId: string): string {
  return JSON.stringify({
    header: {
      msg_id: msgId,
      username: 'username',
      session: sessionId,
      msg_type: 'execute_request',
      version: '5.3',
      date: new Date().toISOString()
    },
    parent_header: {},
    metadata: {},
    content: {
      code,
      silent: false,
      store_history: false,
      user_expressions: {},
      allow_stdin: false,
      stop_on_error: true
    },
    channel: 'shell',
    buffers: []
  })
}

export interface ExecuteResult {
  status: 'ok' | 'error'
  ename: string | null
  evalue: string | null
  traceback: string[]
}

export class KernelConnectionLostError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KernelConnectionLostError'
  }
}

export class JupyterRuntimeClient {
  private readonly timeouts: TransportTimeouts

  constructor(
    private readonly connection: RuntimeConnectionProvider,
    private readonly createSocket: HeaderWebSocketFactory = createUpgradeWebSocket,
    timeouts: Partial<TransportTimeouts> = {}
  ) {
    this.timeouts = { ...DEFAULT_TRANSPORT_TIMEOUTS, ...timeouts }
  }

  /** One request to the runtime's Jupyter server, answered in full within timeoutMs or failed. */
  private async fetchRuntime(path: string, timeoutMs: number, init?: RequestInit, attempt = 0): Promise<BufferedResponse> {
    const info = await this.connection.get(attempt > 0)
    init?.signal?.throwIfAborted()
    const headers = new Headers(init?.headers)
    headers.set(PROXY_TOKEN_HEADER, info.token)
    const response = await fetchBuffered(`${info.url.replace(/\/$/, '')}/${path}`, { ...init, headers }, timeoutMs,
      `${init?.method ?? 'GET'} ${path.split('?')[0]} on the Colab runtime`)
    // An expired or missing proxy token shows up as 404 (sometimes 401/403); refresh once.
    if ((response.status === 401 || response.status === 403 || response.status === 404) && attempt === 0 && path.startsWith('api/kernels')) {
      return await this.fetchRuntime(path, timeoutMs, init, 1)
    }
    return response
  }

  private expectOk(response: BufferedResponse, what: string): BufferedResponse {
    if (!response.ok) {
      const detail = response.bytes.toString('utf8').slice(0, 300)
      throw new Error(`${what} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
    }
    return response
  }

  private parseJson(response: BufferedResponse): unknown {
    return JSON.parse(response.bytes.toString('utf8'))
  }

  async waitForServer(timeoutMs = 5 * 60 * 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let lastStatus = 0
    while (Date.now() < deadline) {
      try {
        const response = await this.fetchRuntime('api', this.timeouts.controlMs)
        lastStatus = response.status
        if (response.ok) {
          return
        }
      } catch (error) {
        log.info('Colab Jupyter server not reachable yet:', error instanceof Error ? error.message : String(error))
      }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    throw new Error(`Colab Jupyter server did not become ready (last HTTP status ${lastStatus})`)
  }

  async makeDirectories(path: string): Promise<void> {
    const segments = path.split('/').filter((segment) => segment.length > 0)
    for (let index = 1; index <= segments.length; index += 1) {
      const prefix = segments.slice(0, index).join('/')
      const existing = await this.fetchRuntime(`api/contents/${encodeContentsPath(prefix)}?content=0`, this.timeouts.contentsMs)
      if (existing.ok) {
        continue
      }
      this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(prefix)}`, this.timeouts.contentsMs, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'directory' })
      }), `Creating remote folder ${prefix}`)
    }
  }

  async uploadText(remotePath: string, text: string): Promise<void> {
    this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}`, this.timeouts.contentsMs, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'file', format: 'text', content: text })
    }), `Uploading ${remotePath}`)
  }

  async uploadFile(localPath: string, remotePath: string, onProgress?: (sentBytes: number, totalBytes: number) => void, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const totalBytes = statSync(localPath).size
    const plan = planUploadChunks(totalBytes)
    const handle = openSync(localPath, 'r')
    try {
      for (const piece of plan) {
        signal?.throwIfAborted()
        const buffer = Buffer.alloc(piece.end - piece.start)
        readSync(handle, buffer, 0, buffer.length, piece.start)
        const body: Record<string, unknown> = { type: 'file', format: 'base64', content: buffer.toString('base64') }
        if (piece.chunk !== null) {
          body.chunk = piece.chunk
        }
        // The limit is per piece (at most 16 MB), so a large capture is not cut off for being large.
        this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}`, this.timeouts.uploadChunkMs, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal
        }), `Uploading ${remotePath}`)
        signal?.throwIfAborted()
        onProgress?.(piece.end, totalBytes)
      }
    } finally {
      closeSync(handle)
    }
  }

  async stat(remotePath: string): Promise<ContentsEntry | null> {
    const response = await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}?content=0`, this.timeouts.contentsMs)
    if (response.status === 404) {
      return null
    }
    return parseContentsEntry(this.parseJson(this.expectOk(response, `Reading ${remotePath}`)))
  }

  async listDirectory(remotePath: string): Promise<ContentsEntry[]> {
    const response = this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}?content=1`, this.timeouts.contentsMs), `Listing ${remotePath}`)
    const payload = this.parseJson(response)
    const entries = isRecord(payload) && Array.isArray(payload.content) ? payload.content : []
    return entries.flatMap((entry): ContentsEntry[] => {
      const parsed = parseContentsEntry(entry)
      return parsed ? [parsed] : []
    })
  }

  async downloadFile(remotePath: string, localPath: string): Promise<number> {
    // Results (.nam, plots, JSON) and checkpoints are a few MB each, so buffering is fine here.
    const response = this.expectOk(await this.fetchRuntime(`files/${encodeContentsPath(remotePath)}`, this.timeouts.downloadMs), `Downloading ${remotePath}`)
    writeFileSync(localPath, response.bytes)
    return response.bytes.length
  }

  // Returns bytes from offset onward, or null if the file does not exist yet.
  async readFrom(remotePath: string, offset: number): Promise<Buffer | null> {
    const response = await this.fetchRuntime(`files/${encodeContentsPath(remotePath)}`, this.timeouts.readMs, {
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : {}
    })
    if (response.status === 404) {
      return null
    }
    if (response.status === 416) {
      return Buffer.alloc(0)
    }
    const bytes = this.expectOk(response, `Reading ${remotePath}`).bytes
    // A server that ignores Range sends the whole file.
    return response.status === 206 || offset === 0 ? bytes : bytes.subarray(offset)
  }

  async createKernel(): Promise<string> {
    // Colab rejects some kernelspec names; omitting the name selects Python 3.
    const response = this.expectOk(await this.fetchRuntime('api/kernels', this.timeouts.createKernelMs, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }), 'Starting a Jupyter kernel')
    const payload = this.parseJson(response)
    if (!isRecord(payload) || typeof payload.id !== 'string') {
      throw new Error('Jupyter did not return a kernel id')
    }
    return payload.id
  }

  async getKernelState(kernelId: string): Promise<string | null> {
    const response = await this.fetchRuntime(`api/kernels/${kernelId}`, this.timeouts.controlMs)
    // fetchRuntime already refreshed the proxy token and retried a 404 once.
    // Only a confirmed absence may cause the engine to discard a saved kernel.
    if (response.status === 404) return null
    const payload = this.parseJson(this.expectOk(response, 'Checking the Jupyter kernel'))
    if (isRecord(payload) && (payload.id === undefined || payload.id === kernelId)) {
      const state = payload.execution_state
      if (state === 'busy' || state === 'idle' || state === 'starting' || state === 'dead') return state
    }
    throw new Error('Jupyter did not return a recognized state for the requested kernel')
  }

  async interruptKernel(kernelId: string): Promise<void> {
    await this.fetchRuntime(`api/kernels/${kernelId}/interrupt`, this.timeouts.controlMs, { method: 'POST' })
  }

  async deleteKernel(kernelId: string): Promise<void> {
    await this.fetchRuntime(`api/kernels/${kernelId}`, this.timeouts.controlMs, { method: 'DELETE' })
  }

  // Keeps one passive kernel-channel websocket attached (reconnecting after drops) until the
  // signal aborts. Colab appears to treat a runtime with no attached client as abandoned.
  async holdConnection(
    kernelId: string,
    signal: AbortSignal,
    onEvent?: (message: string, kind?: 'connected' | 'closed' | 'failed') => void
  ): Promise<{ connects: number; drops: number }> {
    let connects = 0
    let drops = 0
    while (!signal.aborted) {
      try {
        const info = await this.connection.get()
        if (signal.aborted) break
        const sessionId = randomUUID()
        const url = `${info.url.replace(/\/$/, '').replace(/^http/, 'ws')}/api/kernels/${kernelId}/channels?session_id=${sessionId}`
        await new Promise<void>((resolve) => {
          const socket = this.createSocket(url, { [PROXY_TOKEN_HEADER]: info.token })
          let finished = false
          const finish = (message: string): void => {
            if (finished) return
            finished = true
            clearTimeout(openTimeout)
            signal.removeEventListener('abort', stop)
            if (!signal.aborted) {
              drops += 1
              onEvent?.(message, 'closed')
            }
            resolve()
          }
          const stop = (): void => {
            finish('keepalive websocket timed out while connecting')
            try { socket.close() } catch { /* already closed */ }
          }
          const openTimeout = setTimeout(stop, this.timeouts.socketOpenMs)
          signal.addEventListener('abort', stop, { once: true })
          socket.addEventListener('open', () => {
            if (finished) return
            clearTimeout(openTimeout)
            connects += 1
            onEvent?.(`keepalive websocket connected (#${connects})`, 'connected')
          })
          socket.addEventListener('close', (event) => {
            finish(`keepalive websocket closed (code ${String(event.code ?? 'unknown')}${event.reason ? `: ${event.reason}` : ''})`)
          })
        })
      } catch (error) {
        onEvent?.(`keepalive websocket failed: ${error instanceof Error ? error.message : String(error)}`, 'failed')
      }
      if (!signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 5_000))
      }
    }
    return { connects, drops }
  }

  async execute(
    kernelId: string,
    code: string,
    hooks: { onOutput?: (text: string, stream: string) => void; onOpen?: () => void },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<ExecuteResult> {
    const info = await this.connection.get()
    // Jupyter frontends use one id for the channel's session_id and the message header session.
    const sessionId = randomUUID()
    const wsUrl = `${info.url.replace(/\/$/, '').replace(/^http/, 'ws')}/api/kernels/${kernelId}/channels?session_id=${sessionId}`
    const msgId = randomUUID()
    const socket = this.createSocket(wsUrl, { [PROXY_TOKEN_HEADER]: info.token })

    return await new Promise<ExecuteResult>((resolve, reject) => {
      let replyStatus: string | null = null
      let idle = false
      let settled = false
      const errorInfo: { ename: string | null; evalue: string | null; traceback: string[] } = { ename: null, evalue: null, traceback: [] }
      const timeout = options?.timeoutMs ? setTimeout(() => {
        finish(new Error(`Remote execution timed out after ${Math.round((options.timeoutMs ?? 0) / 1000)}s`))
      }, options.timeoutMs) : null
      // The cell may run for hours, but its connection must open promptly or the job is stuck.
      const openTimeout = setTimeout(() => {
        finish(new NetworkTimeoutError('Opening the kernel connection on the Colab runtime', this.timeouts.socketOpenMs))
      }, this.timeouts.socketOpenMs)

      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        clearTimeout(openTimeout)
        options?.signal?.removeEventListener('abort', handleAbort)
        try { socket.close() } catch { /* already closed */ }
        if (error) {
          reject(error)
          return
        }
        resolve({ status: replyStatus === 'ok' ? 'ok' : 'error', ...errorInfo })
      }

      const handleAbort = (): void => {
        void this.interruptKernel(kernelId).catch((error: unknown) => log.warn('Kernel interrupt failed:', error))
      }
      options?.signal?.addEventListener('abort', handleAbort, { once: true })

      socket.addEventListener('open', () => {
        if (settled) return
        clearTimeout(openTimeout)
        try {
          hooks.onOpen?.()
          socket.send(buildExecuteRequest(code, msgId, sessionId))
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
        }
      })
      socket.addEventListener('message', (event) => {
        const raw = typeof event.data === 'string' ? event.data : Buffer.isBuffer(event.data) ? event.data.toString('utf8') : null
        if (process.env.NAM_BOT_COLAB_WS_DEBUG && raw !== null) {
          try {
            const frame: unknown = JSON.parse(raw)
            const header = typeof frame === 'object' && frame !== null ? Reflect.get(frame, 'header') : null
            const channel = typeof frame === 'object' && frame !== null ? Reflect.get(frame, 'channel') : null
            log.info(`[frame] ${String(channel)} ${String(typeof header === 'object' && header !== null ? Reflect.get(header, 'msg_type') : '?')} ${raw.length}B ${raw.includes(msgId) ? 'ours' : ''} ${raw.slice(raw.indexOf('"content"'), raw.indexOf('"content"') + 160)}`)
          } catch {
            log.info(`[frame] unparsable ${raw.slice(0, 160)}`)
          }
        }
        if (raw === null) return
        const parsed = interpretKernelMessage(raw, msgId)
        switch (parsed.kind) {
          case 'stream':
            hooks.onOutput?.(parsed.text, parsed.name)
            break
          case 'display':
            hooks.onOutput?.(`${parsed.text}\n`, 'display')
            break
          case 'error':
            errorInfo.ename = parsed.ename
            errorInfo.evalue = parsed.evalue
            errorInfo.traceback = parsed.traceback
            break
          case 'reply':
            replyStatus = parsed.status
            break
          case 'status':
            if (parsed.state === 'idle') idle = true
            break
          default:
            break
        }
        if (replyStatus !== null && idle) {
          finish()
        }
      })
      socket.addEventListener('error', (event) => {
        const detail: unknown = Reflect.get(event, 'error')
        log.warn('Kernel websocket error:', event.message ?? '', detail instanceof Error ? `${detail.name}: ${detail.message} ${String(Reflect.get(detail, 'cause') ?? '')}` : '')
      })
      socket.addEventListener('close', (event) => {
        if (replyStatus !== null) {
          finish()
          return
        }
        finish(new KernelConnectionLostError(`Kernel websocket closed (code ${String(event.code ?? 'unknown')}${event.reason ? `: ${event.reason}` : ''})`))
      })
    })
  }
}

function parseContentsEntry(value: unknown): ContentsEntry | null {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.path !== 'string') {
    return null
  }
  const type = value.type === 'directory' || value.type === 'notebook' ? value.type : 'file'
  return { name: value.name, path: value.path, type, size: typeof value.size === 'number' ? value.size : null }
}
