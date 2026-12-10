// Google OAuth for an installed (desktop) app: loopback redirect + PKCE.
// Tokens never leave this module except as bearer headers; nothing here logs them.
import { createHash, randomBytes } from 'crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import { dirname } from 'path'
import log from 'electron-log/main'

export const COLAB_SCOPE = 'https://www.googleapis.com/auth/colaboratory'
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 2 * 60 * 1000

export interface DesktopOAuthClient {
  clientId: string
  clientSecret: string
}

export interface PkcePair {
  verifier: string
  challenge: string
}

export interface StoredTokens {
  refreshToken: string
  accessToken: string
  accessTokenExpiresAt: number
  scope: string
  obtainedAt: string
}

interface TokenEndpointResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function parseDesktopClientJson(text: string): DesktopOAuthClient {
  const parsed: unknown = JSON.parse(text)
  const section = isRecord(parsed) ? (parsed.installed ?? parsed.web) : null
  if (!isRecord(section) || typeof section.client_id !== 'string' || typeof section.client_secret !== 'string') {
    throw new Error('OAuth client file is not a Google "installed" client JSON')
  }
  return { clientId: section.client_id, clientSecret: section.client_secret }
}

export function loadDesktopClient(path: string): DesktopOAuthClient {
  return parseDesktopClientJson(readFileSync(path, 'utf8'))
}

export function createPkcePair(): PkcePair {
  const verifier = base64Url(randomBytes(48))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

export function buildAuthorizationUrl(args: {
  clientId: string
  redirectUri: string
  scopes: string[]
  codeChallenge: string
  state: string
  loginHint?: string
}): string {
  const url = new URL(AUTH_ENDPOINT)
  url.searchParams.set('client_id', args.clientId)
  url.searchParams.set('redirect_uri', args.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', args.scopes.join(' '))
  url.searchParams.set('code_challenge', args.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', args.state)
  url.searchParams.set('access_type', 'offline')
  // Without consent, Google omits the refresh token on a repeat sign-in.
  url.searchParams.set('prompt', 'consent select_account')
  if (args.loginHint) {
    url.searchParams.set('login_hint', args.loginHint)
  }
  return url.toString()
}

export type LoopbackCallbackResult =
  | { kind: 'code'; code: string }
  | { kind: 'error'; error: string }
  | { kind: 'ignored' }

export function interpretLoopbackCallback(requestUrl: string, expectedState: string): LoopbackCallbackResult {
  const url = new URL(requestUrl, 'http://127.0.0.1')
  if (url.pathname !== '/') {
    return { kind: 'ignored' }
  }
  const error = url.searchParams.get('error')
  if (error) {
    return { kind: 'error', error }
  }
  const code = url.searchParams.get('code')
  if (!code) {
    return { kind: 'ignored' }
  }
  if (url.searchParams.get('state') !== expectedState) {
    return { kind: 'error', error: 'state_mismatch' }
  }
  return { kind: 'code', code }
}

function parseTokenResponse(value: unknown): TokenEndpointResponse {
  if (!isRecord(value) || typeof value.access_token !== 'string' || typeof value.expires_in !== 'number') {
    throw new Error('Google token endpoint returned an unexpected response')
  }
  return {
    access_token: value.access_token,
    expires_in: value.expires_in,
    refresh_token: typeof value.refresh_token === 'string' ? value.refresh_token : undefined,
    scope: typeof value.scope === 'string' ? value.scope : undefined
  }
}

async function postTokenEndpoint(body: Record<string, string>): Promise<TokenEndpointResponse> {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString()
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    // Error payloads contain only an error code and description, never token material.
    const description = isRecord(payload) ? `${String(payload.error)}: ${String(payload.error_description ?? '')}` : `HTTP ${response.status}`
    throw new Error(`Google token request failed (${description})`)
  }
  return parseTokenResponse(payload)
}

function respondHtml(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
  res.end(`<!doctype html><meta charset="utf-8"><title>NAM-BOT</title><body style="font-family:sans-serif;padding:2rem"><h2>NAM-BOT</h2><p>${message}</p></body>`)
}

export async function authorizeWithLoopback(args: {
  client: DesktopOAuthClient
  scopes: string[]
  openUrl: (url: string) => void | Promise<void>
  loginHint?: string
  timeoutMs?: number
}): Promise<StoredTokens> {
  const pkce = createPkcePair()
  const state = base64Url(randomBytes(16))
  const server: Server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address: AddressInfo | string | null = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('Could not open a loopback port for Google sign-in')
  }
  const port = address.port
  const redirectUri = `http://127.0.0.1:${port}`
  const authUrl = buildAuthorizationUrl({
    clientId: args.client.clientId,
    redirectUri,
    scopes: args.scopes,
    codeChallenge: pkce.challenge,
    state,
    loginHint: args.loginHint
  })

  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Google sign-in timed out')), args.timeoutMs ?? 10 * 60 * 1000)
      server.on('request', (req: IncomingMessage, res: ServerResponse) => {
        const result = interpretLoopbackCallback(req.url ?? '/', state)
        if (result.kind === 'ignored') {
          respondHtml(res, 404, 'Not found.')
          return
        }
        clearTimeout(timeout)
        if (result.kind === 'error') {
          respondHtml(res, 400, `Sign-in was not completed (${result.error}). You can close this tab.`)
          reject(new Error(`Google sign-in failed: ${result.error}`))
          return
        }
        respondHtml(res, 200, 'Signed in to Google Colab. You can close this tab and return to NAM-BOT.')
        resolve(result.code)
      })
      Promise.resolve(args.openUrl(authUrl)).catch((error: unknown) => {
        clearTimeout(timeout)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })

    const tokens = await postTokenEndpoint({
      code,
      client_id: args.client.clientId,
      client_secret: args.client.clientSecret,
      code_verifier: pkce.verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    })
    if (!tokens.refresh_token) {
      throw new Error('Google did not return a refresh token')
    }
    log.info('Colab OAuth sign-in completed', { scope: tokens.scope })
    return {
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      accessTokenExpiresAt: Date.now() + tokens.expires_in * 1000,
      scope: tokens.scope ?? args.scopes.join(' '),
      obtainedAt: new Date().toISOString()
    }
  } finally {
    server.close()
  }
}

export async function refreshAccessToken(client: DesktopOAuthClient, tokens: StoredTokens): Promise<StoredTokens> {
  const refreshed = await postTokenEndpoint({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: tokens.refreshToken,
    grant_type: 'refresh_token'
  })
  return {
    ...tokens,
    accessToken: refreshed.access_token,
    accessTokenExpiresAt: Date.now() + refreshed.expires_in * 1000,
    refreshToken: refreshed.refresh_token ?? tokens.refreshToken
  }
}

export async function revokeToken(token: string): Promise<void> {
  await fetch(REVOKE_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString()
  })
}

export function parseStoredTokens(text: string): StoredTokens {
  const value: unknown = JSON.parse(text)
  if (
    !isRecord(value)
    || typeof value.refreshToken !== 'string'
    || typeof value.accessToken !== 'string'
    || typeof value.accessTokenExpiresAt !== 'number'
  ) {
    throw new Error('Stored Colab tokens are malformed')
  }
  return {
    refreshToken: value.refreshToken,
    accessToken: value.accessToken,
    accessTokenExpiresAt: value.accessTokenExpiresAt,
    scope: typeof value.scope === 'string' ? value.scope : COLAB_SCOPE,
    obtainedAt: typeof value.obtainedAt === 'string' ? value.obtainedAt : new Date(0).toISOString()
  }
}

// File-backed token holder. The real feature should move this into safeStorage-encrypted settings.
export class FileTokenStore {
  private tokens: StoredTokens | null = null
  private refreshing: Promise<StoredTokens> | null = null

  constructor(private readonly path: string, private readonly client: DesktopOAuthClient) {}

  hasTokens(): boolean {
    return this.tokens !== null || existsSync(this.path)
  }

  save(tokens: StoredTokens): void {
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, JSON.stringify(tokens), { encoding: 'utf8', mode: 0o600 })
    this.tokens = tokens
  }

  clear(): void {
    this.tokens = null
    rmSync(this.path, { force: true })
  }

  private load(): StoredTokens {
    if (!this.tokens) {
      if (!existsSync(this.path)) {
        throw new Error('Not signed in to Google Colab')
      }
      this.tokens = parseStoredTokens(readFileSync(this.path, 'utf8'))
    }
    return this.tokens
  }

  async getAccessToken(): Promise<string> {
    const tokens = this.load()
    if (tokens.accessTokenExpiresAt - ACCESS_TOKEN_REFRESH_MARGIN_MS > Date.now()) {
      return tokens.accessToken
    }
    if (!this.refreshing) {
      this.refreshing = refreshAccessToken(this.client, tokens)
        .then((next) => {
          this.save(next)
          return next
        })
        .finally(() => {
          this.refreshing = null
        })
    }
    return (await this.refreshing).accessToken
  }
}
