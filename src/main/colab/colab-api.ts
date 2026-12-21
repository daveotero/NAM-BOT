// Thin client for the Colab REST API (v1beta runtimes/specs/subscription, v1 operations).
import { randomUUID } from 'crypto'
import log from 'electron-log/main'
import { COLAB_API_TIMEOUT_MS, fetchBuffered } from './network'

const API_ROOT = 'https://colaboratory.googleapis.com'

export type ColabVariant = 'VARIANT_UNSPECIFIED' | 'VARIANT_CPU' | 'VARIANT_GPU' | 'VARIANT_TPU'
export type ColabShape = 'SHAPE_UNSPECIFIED' | 'SHAPE_STANDARD' | 'SHAPE_HIGHMEM'

export interface ColabRuntimeSpecKey {
  variant: ColabVariant
  accelerator: string
  shape: ColabShape
}

export interface ColabRuntimeSpec {
  key: ColabRuntimeSpecKey
  eligible: boolean
}

export interface ColabConnectionInfo {
  url: string
  token: string
  expireTime: string
}

export interface ColabRuntime {
  name: string
  runtimeSpec: ColabRuntimeSpecKey | null
  connectionInfo: ColabConnectionInfo | null
  version: string | null
}

export interface ColabOperation {
  name: string
  done: boolean
  error: { code: number; message: string; details: unknown[] } | null
  response: Record<string, unknown> | null
}

export interface CreateRuntimeOptions {
  beforeSubmit?: () => void
  runtimeId?: string
  timeoutMs?: number
  onStatus?: (message: string) => void
  onOperation?: (operation: ColabOperation) => void
  signal?: AbortSignal
}

export class ColabApiError extends Error {
  constructor(message: string, readonly status: number, readonly reason: string | null) {
    super(message)
    this.name = 'ColabApiError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

const VARIANTS: readonly ColabVariant[] = ['VARIANT_UNSPECIFIED', 'VARIANT_CPU', 'VARIANT_GPU', 'VARIANT_TPU']
const SHAPES: readonly ColabShape[] = ['SHAPE_UNSPECIFIED', 'SHAPE_STANDARD', 'SHAPE_HIGHMEM']

function parseVariant(value: unknown): ColabVariant {
  return VARIANTS.find((entry) => entry === value) ?? 'VARIANT_UNSPECIFIED'
}

function parseShape(value: unknown): ColabShape {
  return SHAPES.find((entry) => entry === value) ?? 'SHAPE_UNSPECIFIED'
}

export function parseSpecKey(value: unknown): ColabRuntimeSpecKey | null {
  if (!isRecord(value)) {
    return null
  }
  return {
    variant: parseVariant(value.variant),
    accelerator: asString(value.accelerator) ?? 'NONE',
    shape: parseShape(value.shape)
  }
}

export function parseRuntime(value: unknown): ColabRuntime {
  if (!isRecord(value) || typeof value.name !== 'string') {
    throw new Error('Colab API returned an unexpected runtime')
  }
  const info = isRecord(value.connectionInfo) ? value.connectionInfo : null
  const connectionInfo = info && typeof info.url === 'string' && typeof info.token === 'string'
    ? { url: info.url, token: info.token, expireTime: asString(info.expireTime) ?? new Date(Date.now() + 30 * 60 * 1000).toISOString() }
    : null
  return {
    name: value.name,
    runtimeSpec: parseSpecKey(value.runtimeSpec),
    connectionInfo,
    version: asString(value.version)
  }
}

export function parseOperation(value: unknown): ColabOperation {
  if (!isRecord(value)) {
    throw new Error('Colab API returned an unexpected operation')
  }
  const error = isRecord(value.error)
    ? {
        code: typeof value.error.code === 'number' ? value.error.code : 0,
        message: asString(value.error.message) ?? 'Unknown error',
        details: Array.isArray(value.error.details) ? value.error.details : []
      }
    : null
  return {
    name: asString(value.name) ?? '',
    done: value.done === true,
    error,
    response: isRecord(value.response) ? value.response : null
  }
}

// Cheapest first, from Colab's published compute-unit rates. Unknown accelerators sort last.
const GPU_COST_ORDER = ['T4', 'L4', 'G4', 'A100', 'H100']

export function pickCheapestGpuSpec(specs: ColabRuntimeSpec[]): ColabRuntimeSpecKey | null {
  const candidates = specs.filter((spec) => spec.eligible && spec.key.variant === 'VARIANT_GPU')
  const rank = (spec: ColabRuntimeSpec): number => {
    const index = GPU_COST_ORDER.indexOf(spec.key.accelerator.toUpperCase())
    const acceleratorRank = index === -1 ? GPU_COST_ORDER.length : index
    return acceleratorRank * 2 + (spec.key.shape === 'SHAPE_HIGHMEM' ? 1 : 0)
  }
  const sorted = [...candidates].sort((a, b) => rank(a) - rank(b))
  return sorted[0]?.key ?? null
}

// A specific accelerator (e.g. "L4") on standard RAM when eligible; otherwise the cheapest GPU.
export function pickGpuSpec(specs: ColabRuntimeSpec[], accelerator?: string | null): ColabRuntimeSpecKey | null {
  if (!accelerator) {
    return pickCheapestGpuSpec(specs)
  }
  const matching = specs.filter((spec) => spec.eligible
    && spec.key.variant === 'VARIANT_GPU'
    && spec.key.accelerator.toUpperCase() === accelerator.toUpperCase())
  return (matching.find((spec) => spec.key.shape === 'SHAPE_STANDARD') ?? matching[0])?.key ?? null
}

export function extractErrorReason(details: unknown[]): string | null {
  for (const detail of details) {
    if (isRecord(detail) && typeof detail.reason === 'string') {
      return detail.reason
    }
  }
  return null
}

export function createRuntimeId(): string {
  return `nam-bot-${randomUUID().replace(/-/g, '').slice(0, 20)}`
}

export class ColabApiClient {
  constructor(
    private readonly getAccessToken: () => Promise<string>,
    /** Every call is a small JSON exchange; a stalled one fails as a network problem after this long. */
    private readonly timeoutMs: number = COLAB_API_TIMEOUT_MS
  ) {}

  private async request(method: string, path: string, body?: unknown, beforeSubmit?: () => void): Promise<unknown> {
    const accessToken = await this.getAccessToken()
    beforeSubmit?.()
    const response = await fetchBuffered(`${API_ROOT}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    }, this.timeoutMs, `Colab API ${method} ${path.split('?')[0]}`)
    const text = response.bytes.toString('utf8')
    const payload: unknown = text.length > 0 ? JSON.parse(text) : {}
    if (!response.ok) {
      const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null
      const message = error ? asString(error.message) ?? `HTTP ${response.status}` : `HTTP ${response.status}`
      const reason = error && Array.isArray(error.details) ? extractErrorReason(error.details) : null
      // The canonical code (FAILED_PRECONDITION, RESOURCE_EXHAUSTED, ...) is how refusals are told apart.
      const canonical = error ? asString(error.status) : null
      throw new ColabApiError(`Colab API ${method} ${path} failed: ${message}${canonical ? ` [${canonical}]` : ''}`, response.status, reason)
    }
    return payload
  }

  async getSubscriptionTier(): Promise<string> {
    const payload = await this.request('GET', 'v1beta/subscription')
    return isRecord(payload) ? asString(payload.tier) ?? 'SUBSCRIPTION_TIER_UNSPECIFIED' : 'SUBSCRIPTION_TIER_UNSPECIFIED'
  }

  async listRuntimeSpecs(): Promise<ColabRuntimeSpec[]> {
    const payload = await this.request('GET', 'v1beta/runtimespecs')
    const entries = isRecord(payload) && Array.isArray(payload.runtimeSpecs) ? payload.runtimeSpecs : []
    return entries.flatMap((entry): ColabRuntimeSpec[] => {
      const key = isRecord(entry) ? parseSpecKey(entry.key) : null
      return key && isRecord(entry) ? [{ key, eligible: entry.eligible === true }] : []
    })
  }

  async listRuntimes(): Promise<ColabRuntime[]> {
    const payload = await this.request('GET', 'v1beta/runtimes')
    const entries = isRecord(payload) && Array.isArray(payload.runtimes) ? payload.runtimes : []
    return entries.map(parseRuntime)
  }

  async getRuntime(name: string): Promise<ColabRuntime> {
    return parseRuntime(await this.request('GET', `v1beta/${name}`))
  }

  async deleteRuntime(name: string): Promise<void> {
    await this.request('DELETE', `v1beta/${name}?allowMissing=true`)
  }

  async getOperation(name: string): Promise<ColabOperation> {
    return parseOperation(await this.request('GET', `v1/${name}`))
  }

  async createRuntime(spec: ColabRuntimeSpecKey, runtimeId: string, requestId: string, beforeSubmit?: () => void): Promise<ColabOperation> {
    const query = new URLSearchParams({ runtimeId, requestId }).toString()
    return parseOperation(await this.request('POST', `v1beta/runtimes?${query}`, { runtimeSpec: spec }, beforeSubmit))
  }

  // Creates a runtime and waits until it has connection info. Retries the identical
  // request (same requestId) on transient failures so a retry cannot create a second VM.
  async createRuntimeAndWait(
    spec: ColabRuntimeSpecKey,
    options?: CreateRuntimeOptions
  ): Promise<ColabRuntime> {
    const runtimeId = options?.runtimeId ?? createRuntimeId()
    const requestId = randomUUID()
    const deadline = Date.now() + (options?.timeoutMs ?? 15 * 60 * 1000)
    const name = `runtimes/${runtimeId}`
    const signal = options?.signal

    signal?.throwIfAborted()
    let operation = await this.createRuntime(spec, runtimeId, requestId, options?.beforeSubmit)
    options?.onOperation?.(operation)
    options?.onStatus?.(`Create requested (${operation.done ? 'done' : 'pending'}) for ${name}`)
    while (!operation.done && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 3000))
      signal?.throwIfAborted()
      operation = operation.name
        ? await this.getOperation(operation.name)
        : await this.createRuntime(spec, runtimeId, requestId, options?.beforeSubmit)
      options?.onOperation?.(operation)
    }
    if (operation.error) {
      const reason = extractErrorReason(operation.error.details)
      throw new ColabApiError(
        `Colab could not create the runtime: ${operation.error.message}${reason ? ` (${reason})` : ''}`,
        operation.error.code,
        reason
      )
    }
    if (!operation.done) {
      throw new Error('Timed out waiting for the Colab runtime to be created')
    }

    const responseRuntime = operation.response ? (() => {
      try { return parseRuntime(operation.response) } catch { return null }
    })() : null
    if (responseRuntime?.connectionInfo) {
      return responseRuntime
    }
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const runtime = await this.getRuntime(name)
      if (runtime.connectionInfo) {
        return runtime
      }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    log.warn('Colab runtime never reported connection info', { name })
    throw new Error('Timed out waiting for Colab runtime connection info')
  }
}
