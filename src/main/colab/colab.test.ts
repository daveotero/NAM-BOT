import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { createRuntimeId, extractErrorReason, parseOperation, parseRuntime, pickCheapestGpuSpec, ColabRuntimeSpec } from './colab-api'
import { buildExecuteRequest, encodeContentsPath, interpretKernelMessage, planUploadChunks } from './jupyter-transport'
import {
  buildAuthorizationUrl,
  createPkcePair,
  interpretLoopbackCallback,
  parseDesktopClientJson,
  parseStoredTokens
} from './oauth'
import { buildInstallCell, buildTrainingArgv, buildTrainingCell, parsePrefixedJson, TrainingCellArgs } from './remote-scripts'
import { buildRemoteLearningConfig, parseEsrHistoryTail } from './remote-trainer'

function spec(accelerator: string, shape: ColabRuntimeSpec['key']['shape'], eligible = true, variant: ColabRuntimeSpec['key']['variant'] = 'VARIANT_GPU'): ColabRuntimeSpec {
  return { key: { variant, accelerator, shape }, eligible }
}

describe('Colab OAuth helpers', () => {
  it('reads an installed client JSON', () => {
    expect(parseDesktopClientJson(JSON.stringify({ installed: { client_id: 'id', client_secret: 'secret' } })))
      .toEqual({ clientId: 'id', clientSecret: 'secret' })
    expect(() => parseDesktopClientJson('{"installed":{}}')).toThrow()
  })

  it('creates an S256 PKCE pair', () => {
    const pair = createPkcePair()
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)
    const expected = createHash('sha256').update(pair.verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(pair.challenge).toBe(expected)
  })

  it('builds an offline, consented authorization URL', () => {
    const url = new URL(buildAuthorizationUrl({
      clientId: 'client', redirectUri: 'http://127.0.0.1:5000', scopes: ['a', 'b'], codeChallenge: 'challenge', state: 'state'
    }))
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('scope')).toBe('a b')
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:5000')
    expect(url.searchParams.get('prompt')).toContain('consent')
  })

  it('interprets loopback callbacks', () => {
    expect(interpretLoopbackCallback('/?code=abc&state=s1', 's1')).toEqual({ kind: 'code', code: 'abc' })
    expect(interpretLoopbackCallback('/?code=abc&state=other', 's1')).toEqual({ kind: 'error', error: 'state_mismatch' })
    expect(interpretLoopbackCallback('/?error=access_denied', 's1')).toEqual({ kind: 'error', error: 'access_denied' })
    expect(interpretLoopbackCallback('/favicon.ico', 's1')).toEqual({ kind: 'ignored' })
  })

  it('rejects malformed stored tokens', () => {
    expect(() => parseStoredTokens('{"refreshToken":"r"}')).toThrow()
    expect(parseStoredTokens(JSON.stringify({ refreshToken: 'r', accessToken: 'a', accessTokenExpiresAt: 1 })).refreshToken).toBe('r')
  })
})

describe('Colab API parsing', () => {
  it('picks the cheapest eligible standard GPU', () => {
    const specs = [
      spec('A100', 'SHAPE_STANDARD'),
      spec('T4', 'SHAPE_HIGHMEM'),
      spec('L4', 'SHAPE_STANDARD'),
      spec('T4', 'SHAPE_STANDARD'),
      spec('NONE', 'SHAPE_STANDARD', true, 'VARIANT_CPU')
    ]
    expect(pickCheapestGpuSpec(specs)).toEqual({ variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' })
  })

  it('skips ineligible specs and returns null without a GPU', () => {
    expect(pickCheapestGpuSpec([spec('T4', 'SHAPE_STANDARD', false), spec('L4', 'SHAPE_STANDARD')])?.accelerator).toBe('L4')
    expect(pickCheapestGpuSpec([spec('NONE', 'SHAPE_STANDARD', true, 'VARIANT_CPU')])).toBeNull()
  })

  it('parses runtimes and operations', () => {
    const runtime = parseRuntime({
      name: 'runtimes/x',
      runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' },
      connectionInfo: { url: 'https://example', token: 't', expireTime: '2026-01-01T00:00:00Z' }
    })
    expect(runtime.connectionInfo?.url).toBe('https://example')
    expect(parseRuntime({ name: 'runtimes/y' }).connectionInfo).toBeNull()
    const operation = parseOperation({ name: 'operations/1', done: true, error: { code: 9, message: 'no', details: [{ reason: 'QUOTA' }] } })
    expect(operation.error?.code).toBe(9)
    expect(extractErrorReason(operation.error?.details ?? [])).toBe('QUOTA')
  })

  it('creates RFC-1034 runtime ids', () => {
    expect(createRuntimeId()).toMatch(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/)
  })
})

describe('Jupyter transport helpers', () => {
  it('encodes contents paths per segment', () => {
    expect(encodeContentsPath('content/nam bot/a#b.wav')).toBe('content/nam%20bot/a%23b.wav')
  })

  it('plans chunked uploads with a final -1 chunk', () => {
    expect(planUploadChunks(10, 16)).toEqual([{ start: 0, end: 10, chunk: null }])
    expect(planUploadChunks(40, 16)).toEqual([
      { start: 0, end: 16, chunk: 1 },
      { start: 16, end: 32, chunk: 2 },
      { start: 32, end: 40, chunk: -1 }
    ])
    expect(planUploadChunks(32, 16).map((piece) => piece.chunk)).toEqual([1, -1])
  })

  it('maps kernel messages for the matching request only', () => {
    const message = (type: string, content: Record<string, unknown>, parent = 'm1'): string => JSON.stringify({
      header: { msg_type: type }, parent_header: { msg_id: parent }, content
    })
    expect(interpretKernelMessage(message('stream', { name: 'stdout', text: 'hi' }), 'm1')).toEqual({ kind: 'stream', name: 'stdout', text: 'hi' })
    expect(interpretKernelMessage(message('status', { execution_state: 'idle' }), 'm1')).toEqual({ kind: 'status', state: 'idle' })
    expect(interpretKernelMessage(message('execute_reply', { status: 'error' }), 'm1')).toEqual({ kind: 'reply', status: 'error' })
    expect(interpretKernelMessage(message('stream', { text: 'x' }, 'other'), 'm1')).toEqual({ kind: 'ignored' })
    expect(interpretKernelMessage('not json', 'm1')).toEqual({ kind: 'ignored' })
    expect(interpretKernelMessage(JSON.stringify({ msg_type: 'colab_request' }), 'm1')).toEqual({ kind: 'ignored' })
  })

  it('builds a legacy-protocol execute request', () => {
    const request = JSON.parse(buildExecuteRequest('print(1)', 'm1', 's1'))
    expect(request.channel).toBe('shell')
    expect(request.header.msg_type).toBe('execute_request')
    expect(request.content.code).toBe('print(1)')
  })
})

describe('Remote scripts', () => {
  const args: TrainingCellArgs = {
    workspaceDir: '/content/nam-bot/job',
    launcherPath: '/content/nam-bot/job/train-with-metrics.py',
    dataConfigPath: '/content/nam-bot/job/data.json',
    modelConfigPath: '/content/nam-bot/job/model.json',
    learningConfigPath: '/content/nam-bot/job/learning.json',
    outputRootDir: '/content/nam-bot/job/outputs',
    noShow: true,
    noPlots: false,
    logPath: '/content/nam-bot/job/train.log',
    exitCodePath: '/content/nam-bot/job/exit-code.txt'
  }

  it('passes nam-full arguments in launcher order', () => {
    expect(buildTrainingArgv(args)).toEqual([
      args.launcherPath, args.dataConfigPath, args.modelConfigPath, args.learningConfigPath, args.outputRootDir, '--no-show'
    ])
  })

  it('records the exit code and tees the log', () => {
    const cell = buildTrainingCell(args)
    expect(cell).toContain(JSON.stringify(args.exitCodePath))
    expect(cell).toContain(`log_path=${JSON.stringify(args.logPath)}`)
  })

  it('blocks compromised Lightning releases after install', () => {
    expect(buildInstallCell()).toContain('"2.6.2", "2.6.3"')
  })

  it('parses prefixed JSON lines', () => {
    expect(parsePrefixedJson('noise\nP={"a":1}\n', 'P=')).toEqual({ a: 1 })
    expect(parsePrefixedJson('P=[1]', 'P=')).toBeNull()
  })
})

describe('Remote trainer helpers', () => {
  it('reads the latest epoch from ESR history, ignoring a partial last line', () => {
    const text = '{"epoch":1,"step":10,"models":[{"esr":0.5}]}\n{"epoch":2,"step":20,"models":[{"esr":0.25}]}\n{"epoch":3,'
    expect(parseEsrHistoryTail(text)).toEqual({ epoch: 2, esr: 0.25 })
    expect(parseEsrHistoryTail('')).toBeNull()
  })

  it('requests the GPU unless the preset chose an accelerator', () => {
    expect(buildRemoteLearningConfig({ trainer: { accelerator: 'auto', max_epochs: 5 } }).trainer).toEqual({ accelerator: 'gpu', max_epochs: 5, devices: 1 })
    expect(buildRemoteLearningConfig({ trainer: { accelerator: 'cpu', devices: 2 } }).trainer).toEqual({ accelerator: 'cpu', devices: 2 })
  })
})
