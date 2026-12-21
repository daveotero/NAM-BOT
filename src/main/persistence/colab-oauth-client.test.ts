import { describe, expect, it, vi } from 'vitest'
import {
  COLAB_OAUTH_CLIENT_FILE_ENV,
  COLAB_OAUTH_CLIENT_ID_BUILD_VAR,
  COLAB_OAUTH_CLIENT_SECRET_BUILD_VAR,
  parseGoogleClientJson,
  resolveColabOAuthClient
} from './colab-oauth-client'

const FAKE_CLIENT_ID = 'fake-client-id'
const FAKE_CLIENT_SECRET = 'fake-client-secret'
const FAKE_FILE_PATH = 'fake-dir/fake-client.json'

function installedClientJson(clientId: string = FAKE_CLIENT_ID, clientSecret: string = FAKE_CLIENT_SECRET): string {
  return JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret, redirect_uris: ['http://localhost'] } })
}

function fileReader(text: string): ReturnType<typeof vi.fn<(path: string) => string>> {
  return vi.fn<(path: string) => string>(() => text)
}

describe('parseGoogleClientJson', () => {
  it('reads the installed section of a Google client JSON', () => {
    expect(parseGoogleClientJson(installedClientJson())).toEqual({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET
    })
  })

  it('trims the id and the secret', () => {
    expect(parseGoogleClientJson(installedClientJson(`  ${FAKE_CLIENT_ID}\n`, `\t${FAKE_CLIENT_SECRET} `))).toEqual({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET
    })
  })

  it.each([
    ['text that is not JSON', '{ not json'],
    ['an empty string', ''],
    ['a JSON array', '[]'],
    ['a JSON string', '"installed"'],
    ['JSON null', 'null'],
    ['an object without an installed section', '{}'],
    ['a web client', JSON.stringify({ web: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET } })],
    ['an installed section that is not an object', JSON.stringify({ installed: 'fake-client-id' })],
    ['an installed section that is an array', JSON.stringify({ installed: [FAKE_CLIENT_ID, FAKE_CLIENT_SECRET] })],
    ['a missing client_id', JSON.stringify({ installed: { client_secret: FAKE_CLIENT_SECRET } })],
    ['a missing client_secret', JSON.stringify({ installed: { client_id: FAKE_CLIENT_ID } })],
    ['a client_id that is not a string', JSON.stringify({ installed: { client_id: 42, client_secret: FAKE_CLIENT_SECRET } })],
    ['a client_secret that is not a string', JSON.stringify({ installed: { client_id: FAKE_CLIENT_ID, client_secret: null } })],
    ['an empty client_id', installedClientJson('', FAKE_CLIENT_SECRET)],
    ['an empty client_secret', installedClientJson(FAKE_CLIENT_ID, '')],
    ['a whitespace-only client_secret', installedClientJson(FAKE_CLIENT_ID, '   ')]
  ])('returns null for %s', (_label: string, text: string) => {
    expect(parseGoogleClientJson(text)).toBeNull()
  })
})

describe('resolveColabOAuthClient', () => {
  it('uses the build values, trimmed, when both are set', () => {
    expect(resolveColabOAuthClient({
      buildClientId: `  ${FAKE_CLIENT_ID} `,
      buildClientSecret: `\t${FAKE_CLIENT_SECRET}\n`
    })).toEqual({
      client: { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET },
      source: 'build',
      problem: null
    })
  })

  it('prefers the build values over a client file and does not read the file', () => {
    const readFile = fileReader(installedClientJson('fake-file-client-id', 'fake-file-client-secret'))

    const resolution = resolveColabOAuthClient({
      buildClientId: FAKE_CLIENT_ID,
      buildClientSecret: FAKE_CLIENT_SECRET,
      clientFilePath: FAKE_FILE_PATH,
      readFile
    })

    expect(resolution).toEqual({
      client: { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET },
      source: 'build',
      problem: null
    })
    expect(readFile).not.toHaveBeenCalled()
  })

  it('reads the client file through the injected readFile when there are no build values', () => {
    const readFile = fileReader(installedClientJson('fake-file-client-id', 'fake-file-client-secret'))

    const resolution = resolveColabOAuthClient({ clientFilePath: `  ${FAKE_FILE_PATH}  `, readFile })

    expect(resolution).toEqual({
      client: { clientId: 'fake-file-client-id', clientSecret: 'fake-file-client-secret' },
      source: 'file',
      problem: null
    })
    expect(readFile).toHaveBeenCalledExactlyOnceWith(FAKE_FILE_PATH)
  })

  it('reports no client and names the three variables when nothing is configured', () => {
    const readFile = fileReader(installedClientJson())

    const resolution = resolveColabOAuthClient({ readFile })

    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_ID_BUILD_VAR)
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_SECRET_BUILD_VAR)
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_FILE_ENV)
    expect(resolution.problem).not.toContain('Only one of')
    expect(readFile).not.toHaveBeenCalled()
  })

  it.each([
    ['only the id', { buildClientId: 'fake-lonely-client-id' }, 'fake-lonely-client-id'],
    ['only the secret', { buildClientSecret: 'fake-lonely-client-secret' }, 'fake-lonely-client-secret'],
    ['the id with a blank secret', { buildClientId: 'fake-lonely-client-id', buildClientSecret: '   ' }, 'fake-lonely-client-id']
  ])('does not accept %s and says only one was set without repeating it', (
    _label: string,
    sources: { buildClientId?: string; buildClientSecret?: string },
    givenValue: string
  ) => {
    const resolution = resolveColabOAuthClient(sources)

    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).toContain(
      `Only one of ${COLAB_OAUTH_CLIENT_ID_BUILD_VAR} and ${COLAB_OAUTH_CLIENT_SECRET_BUILD_VAR} was set`
    )
    expect(resolution.problem).not.toContain(givenValue)
  })

  it('falls back to the client file when only one build value is set', () => {
    const readFile = fileReader(installedClientJson('fake-file-client-id', 'fake-file-client-secret'))

    const resolution = resolveColabOAuthClient({
      buildClientId: 'fake-lonely-client-id',
      clientFilePath: FAKE_FILE_PATH,
      readFile
    })

    expect(resolution).toEqual({
      client: { clientId: 'fake-file-client-id', clientSecret: 'fake-file-client-secret' },
      source: 'file',
      problem: null
    })
  })

  it('keeps the half-configured note when the fallback file is unusable', () => {
    const resolution = resolveColabOAuthClient({
      buildClientSecret: 'fake-lonely-client-secret',
      clientFilePath: FAKE_FILE_PATH,
      readFile: fileReader('{}')
    })

    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).toContain('Only one of')
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_FILE_ENV)
    expect(resolution.problem).not.toContain('fake-lonely-client-secret')
  })

  it('returns a problem instead of throwing when the file cannot be read', () => {
    const readFile = vi.fn<(path: string) => string>(() => {
      throw new Error('ENOENT: fake-unreadable-detail')
    })

    const resolution = resolveColabOAuthClient({ clientFilePath: FAKE_FILE_PATH, readFile })

    expect(readFile).toHaveBeenCalledExactlyOnceWith(FAKE_FILE_PATH)
    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_FILE_ENV)
    expect(resolution.problem).toContain('could not be read')
    expect(resolution.problem).not.toContain('fake-unreadable-detail')
  })

  it.each([
    ['a web client', JSON.stringify({ web: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET } })],
    ['invalid JSON', 'not json at all'],
    ['an empty file', ''],
    ['an empty client_secret', installedClientJson(FAKE_CLIENT_ID, '')],
    ['an empty client_id', installedClientJson('', FAKE_CLIENT_SECRET)]
  ])('rejects a file holding %s', (_label: string, text: string) => {
    const resolution = resolveColabOAuthClient({ clientFilePath: FAKE_FILE_PATH, readFile: fileReader(text) })

    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_FILE_ENV)
    expect(resolution.problem).not.toContain(FAKE_CLIENT_ID)
    expect(resolution.problem).not.toContain(FAKE_CLIENT_SECRET)
  })

  it('treats whitespace-only build values as unset', () => {
    const resolution = resolveColabOAuthClient({ buildClientId: '   ', buildClientSecret: '\t\n' })

    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).not.toContain('Only one of')
    expect(resolution.problem).toContain(COLAB_OAUTH_CLIENT_ID_BUILD_VAR)
  })

  it('treats a whitespace-only client file path as unset and does not read it', () => {
    const readFile = fileReader(installedClientJson())

    const resolution = resolveColabOAuthClient({ clientFilePath: '   ', readFile })

    expect(resolution.client).toBeNull()
    expect(resolution.source).toBe('none')
    expect(resolution.problem).toContain('no Google OAuth client')
    expect(readFile).not.toHaveBeenCalled()
  })

  it('uses the client file when the build values are whitespace-only', () => {
    const resolution = resolveColabOAuthClient({
      buildClientId: ' ',
      buildClientSecret: ' ',
      clientFilePath: FAKE_FILE_PATH,
      readFile: fileReader(installedClientJson())
    })

    expect(resolution).toEqual({
      client: { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET },
      source: 'file',
      problem: null
    })
  })
})
