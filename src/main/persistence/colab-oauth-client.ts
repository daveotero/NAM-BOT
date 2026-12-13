// The one place the Google OAuth "Desktop app" client comes from.
//
// Release builds: set MAIN_VITE_COLAB_OAUTH_CLIENT_ID and MAIN_VITE_COLAB_OAUTH_CLIENT_SECRET in
// the environment of `npm run build` (or in an untracked .env.local). electron-vite bakes
// MAIN_VITE_* values into the main bundle. For installed apps Google does not treat the client
// secret as confidential (sign-in uses PKCE), but it still never belongs in the repository.
//
// Development: leave those unset and point NAM_BOT_COLAB_OAUTH_CLIENT_FILE at the client JSON
// downloaded from Google Cloud Console ("installed" client). It is read when the app starts.
import { readFileSync } from 'fs'
import type { ColabOAuthClientConfig } from '../types/colab'

export const COLAB_OAUTH_CLIENT_ID_BUILD_VAR = 'MAIN_VITE_COLAB_OAUTH_CLIENT_ID'
export const COLAB_OAUTH_CLIENT_SECRET_BUILD_VAR = 'MAIN_VITE_COLAB_OAUTH_CLIENT_SECRET'
export const COLAB_OAUTH_CLIENT_FILE_ENV = 'NAM_BOT_COLAB_OAUTH_CLIENT_FILE'

export interface ColabOAuthClientSources {
  /** Values baked in at build time. */
  buildClientId?: string
  buildClientSecret?: string
  /** Development fallback: path of a Google client JSON file. */
  clientFilePath?: string
  readFile?: (path: string) => string
}

export interface ColabOAuthClientResolution {
  client: ColabOAuthClientConfig | null
  source: 'build' | 'file' | 'none'
  /** Why there is no client, in words fit for the log (never contains the id or secret). */
  problem: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clean(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Reads the `installed` section of a Google OAuth client JSON; null when it is something else. */
export function parseGoogleClientJson(text: string): ColabOAuthClientConfig | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const section = isRecord(parsed) ? parsed.installed : null
  if (!isRecord(section) || typeof section.client_id !== 'string' || typeof section.client_secret !== 'string') {
    return null
  }
  const clientId = section.client_id.trim()
  const clientSecret = section.client_secret.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

function readBuildAndEnvironmentSources(): ColabOAuthClientSources {
  return {
    buildClientId: import.meta.env.MAIN_VITE_COLAB_OAUTH_CLIENT_ID,
    buildClientSecret: import.meta.env.MAIN_VITE_COLAB_OAUTH_CLIENT_SECRET,
    clientFilePath: process.env[COLAB_OAUTH_CLIENT_FILE_ENV]
  }
}

export function resolveColabOAuthClient(sources: ColabOAuthClientSources = readBuildAndEnvironmentSources()): ColabOAuthClientResolution {
  const clientId = clean(sources.buildClientId)
  const clientSecret = clean(sources.buildClientSecret)
  if (clientId && clientSecret) {
    return { client: { clientId, clientSecret }, source: 'build', problem: null }
  }
  const halfConfigured = clientId || clientSecret
    ? `Only one of ${COLAB_OAUTH_CLIENT_ID_BUILD_VAR} and ${COLAB_OAUTH_CLIENT_SECRET_BUILD_VAR} was set at build time. `
    : ''

  const clientFilePath = clean(sources.clientFilePath)
  if (!clientFilePath) {
    return {
      client: null,
      source: 'none',
      problem: `${halfConfigured}This build has no Google OAuth client. Build with ${COLAB_OAUTH_CLIENT_ID_BUILD_VAR} and ${COLAB_OAUTH_CLIENT_SECRET_BUILD_VAR}, or set ${COLAB_OAUTH_CLIENT_FILE_ENV} to a client JSON file for development.`
    }
  }

  let text: string
  try {
    text = (sources.readFile ?? ((path: string): string => readFileSync(path, 'utf-8')))(clientFilePath)
  } catch {
    return { client: null, source: 'none', problem: `${halfConfigured}The file named by ${COLAB_OAUTH_CLIENT_FILE_ENV} could not be read.` }
  }
  const client = parseGoogleClientJson(text)
  return client
    ? { client, source: 'file', problem: null }
    : { client: null, source: 'none', problem: `${halfConfigured}The file named by ${COLAB_OAUTH_CLIENT_FILE_ENV} is not a Google "Desktop app" OAuth client JSON.` }
}
