// Google OAuth for an installed (desktop) app: loopback redirect + PKCE.
// Tokens never leave this module except as bearer headers; nothing here logs them.
import { createHash, randomBytes } from 'crypto'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import signInStyle from 'virtual:colab-page-style'
import { fetchBuffered, OAUTH_REVOKE_TIMEOUT_MS, OAUTH_TOKEN_TIMEOUT_MS } from './network'

export const COLAB_SCOPE = 'https://www.googleapis.com/auth/colaboratory'
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'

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
  /** From the sign-in's ID token when the 'email' scope was granted. */
  email?: string
}

interface TokenEndpointResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope?: string
  id_token?: string
}

/** Google answered the token request with an OAuth error such as invalid_grant. */
export class TokenEndpointError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message)
    this.name = 'TokenEndpointError'
  }

  /** The refresh token is revoked or expired: only a new sign-in helps. */
  get needsReauth(): boolean {
    return this.code === 'invalid_grant' || this.code === 'invalid_client' || this.code === 'unauthorized_client'
  }
}

/** Reads the email claim of an ID token received directly from Google's token endpoint. */
export function readIdTokenEmail(idToken: string | undefined): string | null {
  const payload = idToken?.split('.')[1]
  if (!payload) {
    return null
  }
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return isRecord(claims) && typeof claims.email === 'string' ? claims.email : null
  } catch {
    return null
  }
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
    scope: typeof value.scope === 'string' ? value.scope : undefined,
    id_token: typeof value.id_token === 'string' ? value.id_token : undefined
  }
}

async function postTokenEndpoint(body: Record<string, string>): Promise<TokenEndpointResponse> {
  const response = await fetchBuffered(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString()
  }, OAUTH_TOKEN_TIMEOUT_MS, 'Google token request')
  let payload: unknown = null
  try {
    payload = JSON.parse(response.bytes.toString('utf8'))
  } catch {
    // Not JSON: reported by its HTTP status below.
  }
  if (!response.ok) {
    // Error payloads contain only an error code and description, never token material.
    const description = isRecord(payload) ? `${String(payload.error)}: ${String(payload.error_description ?? '')}` : `HTTP ${response.status}`
    const code = isRecord(payload) && typeof payload.error === 'string' ? payload.error : `http_${response.status}`
    throw new TokenEndpointError(`Google token request failed (${description})`, code, response.status)
  }
  return parseTokenResponse(payload)
}

export function signInPage(success: boolean): string {
  const title = success ? 'Signed in to Google Colab' : 'Sign-in incomplete'
  const message = success ? 'You can close this tab and return to NAM-BOT.'
    : 'Close this tab and return to NAM-BOT to try signing in again.'
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title} | NAM-BOT</title><style>${signInStyle}</style></head>
    <body><main><span class="nam-bot-wordmark">NAM-BOT</span><h1>${title}</h1><p>${message}</p></main></body></html>`
}

function respondHtml(res: ServerResponse, success: boolean): Promise<void> {
  if (res.destroyed) return Promise.resolve()
  return new Promise(resolve => {
    res.once('close', resolve)
    res.writeHead(success ? 200 : 400, {
      'Content-Type': 'text/html; charset=utf-8', Connection: 'close',
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; font-src data:; frame-ancestors 'none'"
    })
    res.end(signInPage(success), resolve)
  })
}

export async function authorizeWithLoopback(args: {
  client: DesktopOAuthClient
  scopes: string[]
  openUrl: (url: string) => void | Promise<void>
  loginHint?: string
  timeoutMs?: number
  /** Aborting ends the wait and closes the loopback port (rejects with an AbortError). */
  signal?: AbortSignal
  /** Called with the sign-in URL before the browser is opened. */
  onAuthUrl?: (url: string) => void
  onGranted: (tokens: StoredTokens) => void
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

  let response: ServerResponse | undefined
  let success = false
  try {
    args.onAuthUrl?.(authUrl)
    const code = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Google sign-in timed out')), args.timeoutMs ?? 10 * 60 * 1000)
      const onAbort = (): void => {
        clearTimeout(timeout)
        const error = new Error('Google sign-in was canceled')
        error.name = 'AbortError'
        reject(error)
      }
      if (args.signal?.aborted) {
        onAbort()
        return
      }
      args.signal?.addEventListener('abort', onAbort, { once: true })
      server.on('request', (req: IncomingMessage, res: ServerResponse) => {
        const result = interpretLoopbackCallback(req.url ?? '/', state)
        if (response || result.kind === 'ignored') {
          res.writeHead(404, { Connection: 'close' }).end()
          return
        }
        response = res
        clearTimeout(timeout)
        if (result.kind === 'error') {
          reject(new Error('Google sign-in was not completed.'))
          return
        }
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
    args.signal?.throwIfAborted()
    const email = readIdTokenEmail(tokens.id_token)
    const granted = {
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      accessTokenExpiresAt: Date.now() + tokens.expires_in * 1000,
      scope: tokens.scope ?? args.scopes.join(' '),
      obtainedAt: new Date().toISOString(),
      ...(email ? { email } : {})
    }
    args.onGranted(granted)
    success = true
    return granted
  } finally {
    server.close()
    if (response) await respondHtml(response, success)
    // A browser's keep-alive connection would otherwise hold the port open.
    server.closeAllConnections()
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
  await fetchBuffered(REVOKE_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString()
  }, OAUTH_REVOKE_TIMEOUT_MS, 'Revoking the Google sign-in')
}

