import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ColabStoredTokens } from '../types/colab'
import {
  createColabTokenStore,
  parseColabStoredTokens,
  type SecretCipher,
  type SecretStoreLogger
} from './colab-token-store'

const REFRESH = 'fake-refresh-token-1//abc'
const ACCESS = 'fake-access-token-ya29.xyz'

function sampleTokens(): ColabStoredTokens {
  return {
    refreshToken: REFRESH,
    accessToken: ACCESS,
    accessTokenExpiresAt: 1_800_000_000_000,
    scope: 'https://www.googleapis.com/auth/colaboratory',
    obtainedAt: '2026-12-10T10:00:00.000Z',
    account: { email: 'someone@example.com', tier: 'free', signedInAt: '2026-12-10T10:00:00.000Z' }
  }
}

interface FakeCipher extends SecretCipher {
  available: boolean
  backend: string
  failDecrypt: boolean
}

/** Stands in for safeStorage: reversible, and its output never contains the plain text. */
function createFakeCipher(): FakeCipher {
  const cipher: FakeCipher = {
    available: true,
    backend: 'gnome_libsecret',
    failDecrypt: false,
    isEncryptionAvailable: (): boolean => cipher.available,
    encryptString: (plainText: string): Buffer => {
      if (!cipher.available) throw new Error('Encryption is not available')
      return Buffer.from(Buffer.from(`sealed:${plainText}`, 'utf-8').map((byte: number) => byte ^ 0x5a))
    },
    decryptString: (encrypted: Buffer): string => {
      const text = Buffer.from(encrypted.map((byte: number) => byte ^ 0x5a)).toString('utf-8')
      if (cipher.failDecrypt || !text.startsWith('sealed:')) throw new Error(`Error while decrypting the ciphertext ${text}`)
      return text.slice('sealed:'.length)
    },
    getSelectedStorageBackend: (): string => cipher.backend
  }
  return cipher
}

interface RecordingLogger extends SecretStoreLogger {
  messages: string[]
}

function createLogger(): RecordingLogger {
  const messages: string[] = []
  return {
    messages,
    warn: (message: string): void => { messages.push(message) },
    error: (message: string): void => { messages.push(message) }
  }
}

let directory = ''
let filePath = ''
let cipher: FakeCipher
let logger: RecordingLogger

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'nam-bot-colab-tokens-'))
  filePath = join(directory, 'colab-auth.json')
  cipher = createFakeCipher()
  logger = createLogger()
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function openStore(platform: NodeJS.Platform = 'win32'): ReturnType<typeof createColabTokenStore> {
  return createColabTokenStore({ filePath, cipher, logger, platform })
}

function expectNoTokenMaterial(text: string): void {
  expect(text).not.toContain(REFRESH)
  expect(text).not.toContain(ACCESS)
  expect(text).not.toContain('refreshToken')
  expect(text).not.toContain('someone@example.com')
}

describe('Colab token store', () => {
  it('returns null when nothing was saved', () => {
    expect(openStore().load()).toBeNull()
    expect(existsSync(filePath)).toBe(false)
  })

  it('writes only ciphertext and reads it back in a new instance', () => {
    openStore().save(sampleTokens())

    expectNoTokenMaterial(readFileSync(filePath, 'utf-8'))
    expect(openStore().load()).toEqual(sampleTokens())
    // One file: no backup copy and no leftover temporary file that could outlive a sign-out.
    expect(readdirSync(directory)).toEqual(['colab-auth.json'])
  })

  it('replaces the saved tokens when the access token is refreshed', () => {
    const store = openStore()
    store.save(sampleTokens())
    store.save({ ...sampleTokens(), accessToken: 'fake-access-token-second', accessTokenExpiresAt: 1_800_000_999_000 })

    expect(openStore().load()?.accessToken).toBe('fake-access-token-second')
    expect(readdirSync(directory)).toEqual(['colab-auth.json'])
  })

  it('deletes the file on clear, including an older backup', () => {
    const store = openStore()
    store.save(sampleTokens())
    writeFileSync(`${filePath}.bak`, 'older copy', 'utf-8')

    store.clear()

    expect(readdirSync(directory)).toEqual([])
    expect(store.load()).toBeNull()
    expect(openStore().load()).toBeNull()
  })

  it('keeps tokens in memory only when the system cannot encrypt, and never writes plain text', () => {
    openStore().save(sampleTokens())
    cipher.available = false
    const store = openStore()

    store.save(sampleTokens())

    expect(store.isPersistent()).toBe(false)
    expect(store.load()).toEqual(sampleTokens())
    // The earlier encrypted file is gone too, so a stale sign-in cannot come back later.
    expect(readdirSync(directory)).toEqual([])
    expect(openStore().load()).toBeNull()
    expect(logger.messages.some((message: string) => message.includes('no credential encryption'))).toBe(true)
  })

  it('treats the Linux basic_text backend as no encryption', () => {
    cipher.backend = 'basic_text'
    const store = openStore('linux')

    store.save(sampleTokens())

    expect(store.isPersistent()).toBe(false)
    expect(existsSync(filePath)).toBe(false)
    // The same backend name is ignored elsewhere: only Linux has it.
    expect(openStore('win32').isPersistent()).toBe(true)
  })

  it('leaves the encrypted file alone while the system cannot decrypt it', () => {
    openStore().save(sampleTokens())
    cipher.available = false

    expect(openStore().load()).toBeNull()
    expect(existsSync(filePath)).toBe(true)

    cipher.available = true
    expect(openStore().load()).toEqual(sampleTokens())
  })

  it('drops a file it cannot decrypt and logs no token material', () => {
    openStore().save(sampleTokens())
    cipher.failDecrypt = true

    expect(openStore().load()).toBeNull()
    expect(existsSync(filePath)).toBe(false)
    expect(logger.messages).toHaveLength(1)
    for (const message of logger.messages) expectNoTokenMaterial(message)
  })

  it('drops a file that is not an envelope, such as plain-text tokens left by another tool', () => {
    writeFileSync(filePath, JSON.stringify(sampleTokens()), 'utf-8')

    expect(openStore().load()).toBeNull()
    expect(existsSync(filePath)).toBe(false)
    for (const message of logger.messages) expectNoTokenMaterial(message)
  })

  it('drops a decrypted value that is not a complete token set', () => {
    const envelope = { version: 1, ciphertext: cipher.encryptString(JSON.stringify({ accessToken: ACCESS })).toString('base64') }
    writeFileSync(filePath, JSON.stringify(envelope), 'utf-8')

    expect(openStore().load()).toBeNull()
    expect(existsSync(filePath)).toBe(false)
    for (const message of logger.messages) expectNoTokenMaterial(message)
  })

  it('reads the file once and then answers from memory', () => {
    openStore().save(sampleTokens())
    const decrypt = vi.spyOn(cipher, 'decryptString')
    const store = openStore()

    store.load()
    store.load()

    expect(decrypt).toHaveBeenCalledTimes(1)
  })
})

describe('parseColabStoredTokens', () => {
  it('accepts a complete token set and fills optional fields', () => {
    expect(parseColabStoredTokens({ refreshToken: 'r', accessToken: 'a', accessTokenExpiresAt: 5 })).toEqual({
      refreshToken: 'r',
      accessToken: 'a',
      accessTokenExpiresAt: 5,
      scope: '',
      obtainedAt: new Date(0).toISOString()
    })
  })

  it('keeps a valid account and repairs an unknown tier', () => {
    const parsed = parseColabStoredTokens({ ...sampleTokens(), account: { email: 7, tier: 'enterprise', signedInAt: '2026-12-10T10:00:00.000Z' } })
    expect(parsed?.account).toEqual({ email: null, tier: 'unknown', signedInAt: '2026-12-10T10:00:00.000Z' })
  })

  it('drops an account without a sign-in time', () => {
    expect(parseColabStoredTokens({ ...sampleTokens(), account: { email: 'x@example.com' } })).not.toHaveProperty('account')
  })

  it.each([
    ['null', null],
    ['an array', []],
    ['a missing refresh token', { accessToken: 'a', accessTokenExpiresAt: 5 }],
    ['an empty refresh token', { refreshToken: '', accessToken: 'a', accessTokenExpiresAt: 5 }],
    ['a non-numeric expiry', { refreshToken: 'r', accessToken: 'a', accessTokenExpiresAt: 'soon' }],
    ['an infinite expiry', { refreshToken: 'r', accessToken: 'a', accessTokenExpiresAt: Number.POSITIVE_INFINITY }]
  ])('rejects %s', (_label: string, value: unknown) => {
    expect(parseColabStoredTokens(value)).toBeNull()
  })
})
