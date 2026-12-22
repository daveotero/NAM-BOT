// Test support: builds a session engine wired to the fake Colab, a fake clock, in-memory
// stores and temporary local folders. Nothing in the app imports this.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  ColabJobHandlers,
  ColabJobRequest,
  ColabJobRestart,
  ColabJobResult,
  ColabLatencyAnalysis,
  ColabLogger,
  ColabSessionStatus,
  ColabSettings,
  ColabStateStore,
  ColabStoredTokens,
  ColabTokenStore,
  DEFAULT_COLAB_SETTINGS
} from '../../types/colab'
import { DEFAULT_PRESET_ID, defaultJobSpec, getBuiltInPreset, JobSpec } from '../../types/jobs'
import { AuthSeams, ColabAuthManager } from '../auth-manager'
import { StoredTokens, TokenEndpointError } from '../oauth'
import { ColabSessionEngine } from '../session-engine'
import { ColabRuntimePool } from '../runtime-pool'
import { EngineTimings } from '../session-policy'
import { FakeClock, FakeColab } from './fake-colab'

export const silentLogger: ColabLogger = {
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined
}

export class MemoryTokenStore implements ColabTokenStore {
  saves = 0
  constructor(public tokens: ColabStoredTokens | null) {}
  load(): ColabStoredTokens | null {
    return this.tokens
  }
  save(tokens: ColabStoredTokens): void {
    this.tokens = tokens
    this.saves += 1
  }
  clear(): void {
    this.tokens = null
  }
}

export class MemoryStateStore implements ColabStateStore {
  constructor(public serialized: string | null = null) {}
  load(): string | null {
    return this.serialized
  }
  save(serialized: string): void {
    this.serialized = serialized
  }
  clear(): void {
    this.serialized = null
  }
}

export interface FakeAuth {
  seams: AuthSeams
  refreshes: number
  revoked: string[]
  /** 'ok' refreshes, 'invalid_grant' makes Google reject the refresh token, 'offline' fails the request. */
  refreshMode: 'ok' | 'invalid_grant' | 'offline'
  /** Completes the pending browser sign-in. */
  completeSignIn: (email?: string) => void
  failSignIn: (message: string) => void
  authorizeCalls: number
}

export function createFakeAuth(clock: FakeClock): FakeAuth {
  let resolveSignIn: ((tokens: StoredTokens) => void) | null = null
  let rejectSignIn: ((error: Error) => void) | null = null
  const fake: FakeAuth = {
    refreshes: 0,
    revoked: [],
    refreshMode: 'ok',
    authorizeCalls: 0,
    completeSignIn: (email?: string): void => {
      resolveSignIn?.({
        refreshToken: 'refresh-new',
        accessToken: 'access-new',
        accessTokenExpiresAt: clock.now() + 3_600_000,
        scope: 'colab',
        obtainedAt: new Date(clock.now()).toISOString(),
        ...(email ? { email } : {})
      })
    },
    failSignIn: (message: string): void => rejectSignIn?.(new Error(message)),
    seams: {
      authorize: (args): Promise<StoredTokens> => {
        fake.authorizeCalls += 1
        args.onAuthUrl('https://accounts.google.com/o/oauth2/v2/auth?fake=1')
        return new Promise<StoredTokens>((resolve, reject) => {
          resolveSignIn = (tokens): void => {
            if (!args.signal.aborted) args.onGranted(tokens)
            resolve(tokens)
          }
          rejectSignIn = reject
          args.signal.addEventListener('abort', () => {
            const error = new Error('Google sign-in was canceled')
            error.name = 'AbortError'
            reject(error)
          }, { once: true })
        })
      },
      refresh: async (_client, tokens): Promise<StoredTokens> => {
        fake.refreshes += 1
        if (fake.refreshMode === 'invalid_grant') {
          throw new TokenEndpointError('Google token request failed (invalid_grant: Token has been expired or revoked.)', 'invalid_grant', 400)
        }
        if (fake.refreshMode === 'offline') {
          throw new TypeError('fetch failed')
        }
        return { ...tokens, accessToken: `access-${fake.refreshes}`, accessTokenExpiresAt: clock.now() + 3_600_000 }
      },
      revoke: async (token): Promise<void> => {
        fake.revoked.push(token)
      }
    }
  }
  return fake
}

export function signedInTokens(clock: FakeClock, expiresInMs = 3_600_000): ColabStoredTokens {
  return {
    refreshToken: 'refresh-1',
    accessToken: 'access-0',
    accessTokenExpiresAt: clock.now() + expiresInMs,
    scope: 'colab',
    obtainedAt: new Date(clock.now()).toISOString()
  }
}

export interface Recorder {
  handlers: ColabJobHandlers
  terminal: string
  logs: string[]
  started: Array<{ resumed: boolean; gpu: string }>
  epochs: number[]
  restarts: ColabJobRestart[]
  latency: ColabLatencyAnalysis[]
  /** Runs on every onLog, e.g. to cancel at a known point. */
  onLog: ((message: string) => void) | null
}

export function createRecorder(): Recorder {
  const recorder: Recorder = {
    terminal: '',
    logs: [],
    started: [],
    epochs: [],
    restarts: [],
    latency: [],
    onLog: null,
    handlers: {
      onTerminalData: (chunk): void => {
        recorder.terminal += chunk
      },
      onLog: (message): void => {
        recorder.logs.push(message)
        recorder.onLog?.(message)
      },
      onStarted: (info): void => {
        recorder.started.push({ resumed: info.resumed, gpu: info.runtime.gpu })
      },
      onEpochProgress: (epoch): void => {
        recorder.epochs.push(epoch)
      },
      onLatencyAnalysis: (result): void => {
        recorder.latency.push(result)
      },
      onRestarted: (restart): void => {
        recorder.restarts.push(restart)
      }
    }
  }
  return recorder
}

export interface HarnessOptions {
  clock?: FakeClock
  world?: FakeColab
  tokenStore?: MemoryTokenStore
  stateStore?: MemoryStateStore
  signedIn?: boolean
  settings?: Partial<ColabSettings>
  timings?: Partial<EngineTimings>
  root?: string
  /** How Google answers token refreshes from the first call on. */
  refreshMode?: FakeAuth['refreshMode']
  /** Where the engine logs; silent unless a test wants to read it. */
  logger?: ColabLogger
}

/** A logger that keeps what the engine wrote, one line per call. */
export function createCapturingLogger(): ColabLogger & { lines: string[] } {
  const lines: string[] = []
  const write = (level: string): ColabLogger['info'] => (message: string, ...details: unknown[]): void => {
    lines.push(`${level} ${message} ${details.map((detail) => (typeof detail === 'string' ? detail : JSON.stringify(detail))).join(' ')}`.trim())
  }
  return { lines, info: write('info'), warn: write('warn'), error: write('error') }
}

export interface Harness<T = ColabSessionEngine> {
  clock: FakeClock
  world: FakeColab
  engine: T
  auth: ColabAuthManager
  fakeAuth: FakeAuth
  tokenStore: MemoryTokenStore
  stateStore: MemoryStateStore
  statuses: ColabSessionStatus[]
  root: string
  request: (jobId: string, overrides?: Partial<ColabJobRequest>) => ColabJobRequest
  /** Starts a job and returns its promise and what its handlers received. */
  start: (jobId: string, overrides?: Partial<ColabJobRequest>) => { promise: Promise<ColabJobResult>; recorder: Recorder; request: ColabJobRequest }
  cleanup: () => void
}

const roots: string[] = []

export function removeTestFolders(): void {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
}

export function createHarness(options: HarnessOptions & { pool: true }): Harness<ColabRuntimePool>
export function createHarness(options?: HarnessOptions): Harness
export function createHarness(options: HarnessOptions & { pool?: boolean } = {}): Harness<ColabSessionEngine | ColabRuntimePool> {
  const clock = options.clock ?? new FakeClock()
  const world = options.world ?? new FakeColab(clock)
  const tokenStore = options.tokenStore ?? new MemoryTokenStore(options.signedIn === false ? null : signedInTokens(clock))
  const stateStore = options.stateStore ?? new MemoryStateStore()
  const fakeAuth = createFakeAuth(clock)
  fakeAuth.refreshMode = options.refreshMode ?? 'ok'
  const auth = new ColabAuthManager({
    oauthClient: { clientId: 'client-id', clientSecret: 'client-secret' },
    tokenStore,
    openExternal: async (): Promise<void> => undefined,
    logger: silentLogger,
    clock,
    seams: fakeAuth.seams
  })
  world.getAccessToken = (): Promise<string> => auth.getAccessToken()
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'nam-bot-colab-test-'))
  if (!options.root) {
    roots.push(root)
  }
  mkdirSync(join(root, 'audio'), { recursive: true })
  const inputAudioPath = join(root, 'audio', 'input.wav')
  const outputAudioPath = join(root, 'audio', 'output.wav')
  writeFileSync(inputAudioPath, Buffer.alloc(2048, 1))
  writeFileSync(outputAudioPath, Buffer.alloc(4096, 2))

  const Engine = options.pool ? ColabRuntimePool : ColabSessionEngine
  const engine = new Engine({
    auth,
    api: world.api,
    createTransport: world.createTransport,
    stateStore,
    clock,
    logger: options.logger ?? silentLogger,
    settings: { ...DEFAULT_COLAB_SETTINGS, enabled: true, ...options.settings },
    timings: options.timings
  })
  const statuses: ColabSessionStatus[] = []
  engine.onStatus((status) => {
    statuses.push(status)
  })

  const request = (jobId: string, overrides: Partial<ColabJobRequest> = {}): ColabJobRequest => {
    const outputRootDir = join(root, 'out', jobId)
    const job: JobSpec = {
      ...defaultJobSpec,
      id: jobId,
      name: `Job ${jobId}`,
      createdAt: new Date(clock.now()).toISOString(),
      updatedAt: new Date(clock.now()).toISOString(),
      inputAudioPath,
      outputAudioPath,
      outputRootDir,
      trainingTarget: 'colab'
    }
    return {
      jobId,
      job,
      preset: getBuiltInPreset(DEFAULT_PRESET_ID),
      workspaceDir: join(root, 'workspaces', jobId),
      outputRootDir,
      noPlots: true,
      ...overrides
    }
  }

  return {
    clock,
    world,
    engine,
    auth,
    fakeAuth,
    tokenStore,
    stateStore,
    statuses,
    root,
    request,
    start: (jobId, overrides) => {
      const recorder = createRecorder()
      const jobRequest = request(jobId, overrides)
      return { promise: engine.runJob(jobRequest, recorder.handlers), recorder, request: jobRequest }
    },
    cleanup: removeTestFolders
  }
}

/** The exact trainer output the fake writes for a run of `total` epochs starting after `from`. */
export function expectedTrainerLog(total: number, from = 0): string {
  let text = from > 0 ? `Restoring states from the checkpoint at epoch ${from}\n` : 'Starting training\n'
  for (let epoch = from + 1; epoch <= total; epoch += 1) {
    text += `Epoch ${epoch}/${total}: 100%|███| ESR=${(1 / epoch).toFixed(4)}\n`
  }
  return `${text}Exported model\n`
}
