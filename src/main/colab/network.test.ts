import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ColabApiClient } from './colab-api'
import { classifyColabError } from './guidance'
import { HeaderWebSocket, JupyterRuntimeClient, RuntimeConnectionProvider, UPLOAD_CHUNK_BYTES } from './jupyter-transport'
import { DEFAULT_TRANSPORT_TIMEOUTS, fetchBuffered, NetworkTimeoutError, TransportTimeouts, withTimeout } from './network'
import { refreshAccessToken } from './oauth'

interface SeenRequest {
  url: string
  signal: AbortSignal | null
}

const seen: SeenRequest[] = []

/** A server that accepts the request and never answers; it only notices when the client gives up. */
function stubStalledFetch(): void {
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? null
    seen.push({ url: String(input), signal })
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')), { once: true })
    })
  })
}

/** A server that sends its headers and then stops in the middle of the body. */
function stubStalledBody(): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen.push({ url: String(input), signal: init?.signal ?? null })
    return new Response(new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode('{"partial":'))
      }
    }), { status: 200 })
  })
}

async function timeoutOf(call: Promise<unknown>): Promise<number> {
  try {
    await call
  } catch (error) {
    expect(error).toBeInstanceOf(NetworkTimeoutError)
    return error instanceof NetworkTimeoutError ? error.timeoutMs : -1
  }
  throw new Error('The call was expected to time out')
}

const SHORT: TransportTimeouts = { controlMs: 10, createKernelMs: 15, contentsMs: 20, readMs: 25, uploadChunkMs: 30, downloadMs: 35, socketOpenMs: 40 }

function createClient(socketFactory?: () => HeaderWebSocket): JupyterRuntimeClient {
  const api = new ColabApiClient(async () => 'access-token', 45)
  const connection = new RuntimeConnectionProvider(api, 'runtimes/nam-bot-test', {
    url: 'https://runtime.example.test',
    token: 'proxy-token',
    expireTime: new Date(Date.now() + 3_600_000).toISOString()
  })
  return socketFactory ? new JupyterRuntimeClient(connection, socketFactory, SHORT) : new JupyterRuntimeClient(connection, undefined, SHORT)
}

let folder: string | null = null

it('aborts a multipart upload during the first PUT and ignores its late response', async () => {
  folder = mkdtempSync(join(tmpdir(), 'nam-upload-'))
  const local = join(folder, 'capture.wav')
  writeFileSync(local, Buffer.alloc(UPLOAD_CHUNK_BYTES + 1))
  const cancel = new AbortController()
  const progress = vi.fn()
  const put = vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
    expect(init.method).toBe('PUT')
    cancel.abort()
    expect(init.signal?.aborted).toBe(true)
    return new Response('{}')
  })
  vi.stubGlobal('fetch', put)
  await expect(createClient().uploadFile(local, 'content/capture.wav', progress, cancel.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(put).toHaveBeenCalledOnce()
  expect(progress).not.toHaveBeenCalled()
})

afterEach(() => {
  vi.unstubAllGlobals()
  seen.length = 0
  if (folder) rmSync(folder, { recursive: true, force: true })
  folder = null
})

describe('Jupyter kernel status', () => {
  it.each([401, 403, 404, 429, 500, 502, 503, 504])('only reports a missing kernel for a confirmed 404 (HTTP %i)', async status => {
    let probes = 0
    vi.stubGlobal('fetch', async (url: string): Promise<Response> => {
      if (url.endsWith('/api/kernels/kernel-1')) {
        probes += 1
        return new Response('{}', { status })
      }
      return new Response(JSON.stringify({
        name: 'runtimes/nam-bot-test',
        connectionInfo: { url: 'https://runtime.example.test', token: 'refreshed' }
      }))
    })
    const state = createClient().getKernelState('kernel-1')
    if (status === 404) await expect(state).resolves.toBeNull()
    else await expect(state).rejects.toThrow(`HTTP ${status}`)
    expect(probes).toBe([401, 403, 404].includes(status) ? 2 : 1)
  })

  it.each(['null', '[]', '{}', 'invalid', '{"execution_state":null}', '{"execution_state":42}',
    '{"execution_state":"unknown"}', '{"execution_state":""}', '{"id":"other","execution_state":"idle"}'
  ])('rejects an indeterminate kernel response: %s', async body => {
    vi.stubGlobal('fetch', async (): Promise<Response> => new Response(body))
    await expect(createClient().getKernelState('kernel-1')).rejects.toThrow()
  })

  it.each(['busy', 'idle', 'starting', 'dead'])('recognizes the %s kernel state', async state => {
    vi.stubGlobal('fetch', async (): Promise<Response> => new Response(JSON.stringify({ id: 'kernel-1', execution_state: state })))
    await expect(createClient().getKernelState('kernel-1')).resolves.toBe(state)
  })
})

describe('time limits on Colab network calls', () => {
  it('fails a request that never gets an answer, aborts it, and counts it as a network problem', async () => {
    stubStalledFetch()
    const started = Date.now()
    const error: unknown = await fetchBuffered('https://example.test/x', undefined, 20, 'GET x').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NetworkTimeoutError)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(seen[0].signal?.aborted).toBe(true)
    // The engine then treats it like a dropped connection: it waits and retries instead of failing the job.
    expect(classifyColabError(error)).toBe('network')
  })

  it('also covers an answer that stops in the middle of its body', async () => {
    stubStalledBody()
    expect(await timeoutOf(fetchBuffered('https://example.test/x', undefined, 20, 'GET x'))).toBe(20)
    expect(seen[0].signal?.aborted).toBe(true)
  })

  it('leaves a request that answers in time alone', async () => {
    vi.stubGlobal('fetch', async (): Promise<Response> => new Response('{"ok":true}', { status: 200 }))
    const response = await fetchBuffered('https://example.test/x', undefined, 1_000, 'GET x')
    expect(response.ok).toBe(true)
    expect(response.bytes.toString('utf8')).toBe('{"ok":true}')
    expect(await withTimeout('quick', 1_000, async () => 7)).toBe(7)
  })

  it('gives every Colab API call the API limit', async () => {
    stubStalledFetch()
    const api = new ColabApiClient(async () => 'access-token', 15)
    expect(await timeoutOf(api.getRuntime('runtimes/nam-bot-test'))).toBe(15)
    expect(await timeoutOf(api.deleteRuntime('runtimes/nam-bot-test'))).toBe(15)
    expect(await timeoutOf(api.listRuntimeSpecs())).toBe(15)
    expect(await timeoutOf(api.createRuntimeAndWait({ variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }))).toBe(15)
    expect(seen.every((request) => request.url.startsWith('https://colaboratory.googleapis.com/') && request.signal?.aborted === true)).toBe(true)
  })

  it('reports the accepted create operation before a canceled poll can lose it', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => new Response('{"name":"operations/accepted","done":false}'))
      vi.stubGlobal('fetch', fetchMock)
      const abort = new AbortController()
      const api = new ColabApiClient(async () => 'test-access')
      const operations: string[] = []
      const attempt = api.createRuntimeAndWait({ variant: 'VARIANT_GPU', accelerator: 'L4', shape: 'SHAPE_STANDARD' }, {
        signal: abort.signal,
        onOperation: operation => {
          operations.push(operation.name)
          abort.abort()
        }
      })
      const stopped = expect(attempt).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(3_001)
      await stopped
      expect(operations).toEqual(['operations/accepted'])
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives the Google token refresh a limit', async () => {
    stubStalledFetch()
    vi.useFakeTimers()
    try {
      const refreshing = refreshAccessToken({ clientId: 'id', clientSecret: 'secret' }, {
        refreshToken: 'refresh', accessToken: 'access', accessTokenExpiresAt: 0, scope: 'colab', obtainedAt: new Date(0).toISOString()
      }).catch((caught: unknown) => caught)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(await refreshing).toBeInstanceOf(NetworkTimeoutError)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives each kind of runtime request the limit that fits it', async () => {
    stubStalledFetch()
    folder = mkdtempSync(join(tmpdir(), 'nam-bot-colab-net-'))
    const local = join(folder, 'capture.wav')
    writeFileSync(local, Buffer.alloc(64, 1))
    const client = createClient()

    expect(await timeoutOf(client.getKernelState('kernel-1'))).toBe(SHORT.controlMs)
    expect(await timeoutOf(client.interruptKernel('kernel-1'))).toBe(SHORT.controlMs)
    expect(await timeoutOf(client.deleteKernel('kernel-1'))).toBe(SHORT.controlMs)
    expect(await timeoutOf(client.createKernel())).toBe(SHORT.createKernelMs)
    expect(await timeoutOf(client.stat('content/nam-bot/x'))).toBe(SHORT.contentsMs)
    expect(await timeoutOf(client.listDirectory('content/nam-bot'))).toBe(SHORT.contentsMs)
    expect(await timeoutOf(client.makeDirectories('content/nam-bot'))).toBe(SHORT.contentsMs)
    expect(await timeoutOf(client.uploadText('content/nam-bot/x.json', '{}'))).toBe(SHORT.contentsMs)
    expect(await timeoutOf(client.readFrom('content/nam-bot/train.log', 100))).toBe(SHORT.readMs)
    expect(await timeoutOf(client.uploadFile(local, 'content/nam-bot/capture.wav'))).toBe(SHORT.uploadChunkMs)
    expect(await timeoutOf(client.downloadFile('content/nam-bot/model.nam', join(folder, 'model.nam')))).toBe(SHORT.downloadMs)
    expect(seen.every((request) => request.signal?.aborted === true)).toBe(true)
  })

  it('fails a cell whose kernel connection never opens, instead of waiting for ever', async () => {
    let closed = false
    let lateOpen = (): void => undefined
    const send = vi.fn()
    const neverOpens: HeaderWebSocket = {
      readyState: 0,
      send,
      close: (): void => { closed = true },
      addEventListener: (type, listener): void => {
        if (type === 'open') lateOpen = (): void => listener({})
      }
    }
    const client = createClient(() => neverOpens)
    expect(await timeoutOf(client.execute('kernel-1', 'print(1)', {}))).toBe(SHORT.socketOpenMs)
    expect(closed).toBe(true)
    lateOpen()
    expect(send).not.toHaveBeenCalled()
  })

  it('retries a stalled keepalive and only times out the opening handshake', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    try {
      const close = vi.fn()
      const opens: Array<() => void> = []
      const client = createClient((): HeaderWebSocket => ({
        readyState: 0,
        send: vi.fn(),
        close,
        addEventListener: (type, listener): void => {
          if (type === 'open') opens.push((): void => listener({}))
        }
      }))
      const holding = client.holdConnection('kernel-1', controller.signal)
      await vi.advanceTimersByTimeAsync(SHORT.socketOpenMs + 5_000)
      expect(close).toHaveBeenCalledOnce()
      expect(opens).toHaveLength(2)
      opens[0]()
      opens[1]()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(close).toHaveBeenCalledOnce()
      controller.abort()
      expect(await holding).toEqual({ connects: 1, drops: 1 })
      expect(close).toHaveBeenCalledTimes(2)
    } finally {
      controller.abort()
      vi.useRealTimers()
    }
  })

  it('keeps control calls short and transfers generous by default', () => {
    const limits = DEFAULT_TRANSPORT_TIMEOUTS
    expect(limits.controlMs).toBeLessThanOrEqual(15_000)
    expect(limits.controlMs).toBeLessThan(limits.contentsMs)
    expect(limits.contentsMs).toBeLessThanOrEqual(limits.readMs)
    expect(limits.readMs).toBeLessThan(limits.uploadChunkMs)
    expect(limits.uploadChunkMs).toBeGreaterThanOrEqual(5 * 60_000)
    expect(limits.downloadMs).toBeGreaterThanOrEqual(5 * 60_000)
  })
})
