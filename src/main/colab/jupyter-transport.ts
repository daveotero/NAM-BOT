// Jupyter server access through the Colab runtime proxy: contents API for files,
// kernels REST + the legacy JSON websocket protocol for streamed execution.
import { randomUUID } from 'crypto'
import { closeSync, openSync, readSync, statSync, writeFileSync } from 'fs'
import log from 'electron-log/main'
import { ColabApiClient, ColabConnectionInfo } from './colab-api'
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

// Node's built-in (undici) WebSocket accepts request headers as a non-standard init option,
// but in the spike it dropped Colab kernel channels with close 1006 (internal TypeError) right
// after the first output frames. Kept for comparison; the default is createUpgradeWebSocket.
export const createNodeWebSocket: HeaderWebSocketFactory = (url, headers) => {
  const ctor: unknown = Reflect.get(globalThis, 'WebSocket')
  if (typeof ctor !== 'function') {
    throw new Error('This Node runtime has no built-in WebSocket')
  }
  const socket: HeaderWebSocket = Reflect.construct(ctor, [url, { headers }])
  return socket
}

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
  constructor(
    private readonly connection: RuntimeConnectionProvider,
    private readonly createSocket: HeaderWebSocketFactory = createUpgradeWebSocket
  ) {}

  private async fetchRuntime(path: string, init?: RequestInit, attempt = 0): Promise<Response> {
    const info = await this.connection.get(attempt > 0)
    const headers = new Headers(init?.headers)
    headers.set(PROXY_TOKEN_HEADER, info.token)
    const response = await fetch(`${info.url.replace(/\/$/, '')}/${path}`, { ...init, headers })
    // An expired or missing proxy token shows up as 404 (sometimes 401/403); refresh once.
    if ((response.status === 401 || response.status === 403 || response.status === 404) && attempt === 0 && path.startsWith('api/kernels')) {
      return await this.fetchRuntime(path, init, 1)
    }
    return response
  }

  private async expectOk(response: Response, what: string): Promise<Response> {
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`${what} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
    }
    return response
  }

  async waitForServer(timeoutMs = 5 * 60 * 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let lastStatus = 0
    while (Date.now() < deadline) {
      try {
        const response = await this.fetchRuntime('api')
        lastStatus = response.status
        await response.arrayBuffer()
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
      const existing = await this.fetchRuntime(`api/contents/${encodeContentsPath(prefix)}?content=0`)
      await existing.arrayBuffer()
      if (existing.ok) {
        continue
      }
      await this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(prefix)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'directory' })
      }), `Creating remote folder ${prefix}`).then((response) => response.arrayBuffer())
    }
  }

  async uploadText(remotePath: string, text: string): Promise<void> {
    await this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'file', format: 'text', content: text })
    }), `Uploading ${remotePath}`).then((response) => response.arrayBuffer())
  }

  async uploadFile(localPath: string, remotePath: string, onProgress?: (sentBytes: number, totalBytes: number) => void): Promise<void> {
    const totalBytes = statSync(localPath).size
    const plan = planUploadChunks(totalBytes)
    const handle = openSync(localPath, 'r')
    try {
      for (const piece of plan) {
        const buffer = Buffer.alloc(piece.end - piece.start)
        readSync(handle, buffer, 0, buffer.length, piece.start)
        const body: Record<string, unknown> = { type: 'file', format: 'base64', content: buffer.toString('base64') }
        if (piece.chunk !== null) {
          body.chunk = piece.chunk
        }
        await this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }), `Uploading ${remotePath}`).then((response) => response.arrayBuffer())
        onProgress?.(piece.end, totalBytes)
      }
    } finally {
      closeSync(handle)
    }
  }

  async stat(remotePath: string): Promise<ContentsEntry | null> {
    const response = await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}?content=0`)
    if (response.status === 404) {
      await response.arrayBuffer()
      return null
    }
    const payload: unknown = await (await this.expectOk(response, `Reading ${remotePath}`)).json()
    return parseContentsEntry(payload)
  }

  async listDirectory(remotePath: string): Promise<ContentsEntry[]> {
    const response = await this.expectOk(await this.fetchRuntime(`api/contents/${encodeContentsPath(remotePath)}?content=1`), `Listing ${remotePath}`)
    const payload: unknown = await response.json()
    const entries = isRecord(payload) && Array.isArray(payload.content) ? payload.content : []
    return entries.flatMap((entry): ContentsEntry[] => {
      const parsed = parseContentsEntry(entry)
      return parsed ? [parsed] : []
    })
  }

  async downloadFile(remotePath: string, localPath: string): Promise<number> {
    const response = await this.expectOk(await this.fetchRuntime(`files/${encodeContentsPath(remotePath)}`), `Downloading ${remotePath}`)
    // Results (.nam, plots, JSON) are a few MB at most, so buffering is fine here.
    const bytes = Buffer.from(await response.arrayBuffer())
    writeFileSync(localPath, bytes)
    return bytes.length
  }

  // Returns bytes from offset onward, or null if the file does not exist yet.
  async readFrom(remotePath: string, offset: number): Promise<Buffer | null> {
    const response = await this.fetchRuntime(`files/${encodeContentsPath(remotePath)}`, {
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : {}
    })
    if (response.status === 404) {
      await response.arrayBuffer()
      return null
    }
    if (response.status === 416) {
      await response.arrayBuffer()
      return Buffer.alloc(0)
    }
    const bytes = Buffer.from(await (await this.expectOk(response, `Reading ${remotePath}`)).arrayBuffer())
    // A server that ignores Range sends the whole file.
    return response.status === 206 || offset === 0 ? bytes : bytes.subarray(offset)
  }

  async createKernel(): Promise<string> {
    // Colab rejects some kernelspec names; omitting the name selects Python 3.
    const response = await this.expectOk(await this.fetchRuntime('api/kernels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }), 'Starting a Jupyter kernel')
    const payload: unknown = await response.json()
    if (!isRecord(payload) || typeof payload.id !== 'string') {
      throw new Error('Jupyter did not return a kernel id')
    }
    return payload.id
  }

  async getKernelState(kernelId: string): Promise<string | null> {
    const response = await this.fetchRuntime(`api/kernels/${kernelId}`)
    if (!response.ok) {
      await response.arrayBuffer()
      return null
    }
    const payload: unknown = await response.json()
    return isRecord(payload) && typeof payload.execution_state === 'string' ? payload.execution_state : null
  }

  async interruptKernel(kernelId: string): Promise<void> {
    const response = await this.fetchRuntime(`api/kernels/${kernelId}/interrupt`, { method: 'POST' })
    await response.arrayBuffer()
  }

  async deleteKernel(kernelId: string): Promise<void> {
    const response = await this.fetchRuntime(`api/kernels/${kernelId}`, { method: 'DELETE' })
    await response.arrayBuffer()
  }

  // Keeps one passive kernel-channel websocket attached (reconnecting after drops) until the
  // signal aborts. Colab appears to treat a runtime with no attached client as abandoned.
  async holdConnection(kernelId: string, signal: AbortSignal, onEvent?: (message: string) => void): Promise<{ connects: number; drops: number }> {
    let connects = 0
    let drops = 0
    while (!signal.aborted) {
      try {
        const info = await this.connection.get()
        const sessionId = randomUUID()
        const url = `${info.url.replace(/\/$/, '').replace(/^http/, 'ws')}/api/kernels/${kernelId}/channels?session_id=${sessionId}`
        await new Promise<void>((resolve) => {
          const socket = this.createSocket(url, { [PROXY_TOKEN_HEADER]: info.token })
          const stop = (): void => {
            try { socket.close() } catch { /* already closed */ }
          }
          signal.addEventListener('abort', stop, { once: true })
          socket.addEventListener('open', () => {
            connects += 1
            onEvent?.(`keepalive websocket connected (#${connects})`)
          })
          socket.addEventListener('close', (event) => {
            signal.removeEventListener('abort', stop)
            if (!signal.aborted) {
              drops += 1
              onEvent?.(`keepalive websocket closed (code ${String(event.code ?? 'unknown')}${event.reason ? `: ${event.reason}` : ''})`)
            }
            resolve()
          })
        })
      } catch (error) {
        onEvent?.(`keepalive websocket failed: ${error instanceof Error ? error.message : String(error)}`)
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

      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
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
        hooks.onOpen?.()
        socket.send(buildExecuteRequest(code, msgId, sessionId))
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
