// Encrypted-at-rest storage for the Google sign-in tokens. The file holds only ciphertext from
// the operating system's credential protection (Electron safeStorage: DPAPI on Windows, Keychain
// on macOS). Nothing in this module logs token material.
import { existsSync, readFileSync } from 'fs'
import type { ColabAccount, ColabStoredTokens, ColabTier, ColabTokenStore } from '../types/colab'
import { atomicWriteFileSync, removeFileIfExistsSync } from './atomicFile'

/** The part of Electron's safeStorage this store needs; faked in tests. */
export interface SecretCipher {
  isEncryptionAvailable: () => boolean
  encryptString: (plainText: string) => Buffer
  decryptString: (encrypted: Buffer) => string
  /** Linux only: `basic_text` means a hard-coded key, which is not protection. */
  getSelectedStorageBackend?: () => string
}

export interface SecretStoreLogger {
  warn: (message: string) => void
  error: (message: string) => void
}

export interface EncryptedStoreOptions<T> {
  filePath: string
  cipher: SecretCipher
  /** Returns the stored value from parsed JSON, or null when it is not a usable value. */
  parse: (value: unknown) => T | null
  logger: SecretStoreLogger
  platform?: NodeJS.Platform
}

export interface EncryptedStore<T> {
  /** The stored value, or null when nothing usable is stored. */
  load: () => T | null
  save: (value: T) => void
  /** Forgets the value and deletes every file this store wrote. */
  clear: () => void
  /** False when the operating system offers no encryption: values then last only until the app closes. */
  isPersistent: () => boolean
}

const ENVELOPE_VERSION = 1

interface Envelope {
  version: number
  ciphertext: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEnvelope(text: string): Envelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.version !== ENVELOPE_VERSION || typeof parsed.ciphertext !== 'string' || parsed.ciphertext.length === 0) {
    return null
  }
  return { version: ENVELOPE_VERSION, ciphertext: parsed.ciphertext }
}

function describeError(error: unknown): string {
  // Only the error class: a message could quote the text that failed to parse.
  return error instanceof Error ? error.name : typeof error
}

export function createEncryptedStore<T>(options: EncryptedStoreOptions<T>): EncryptedStore<T> {
  const { filePath, cipher, parse, logger } = options
  const platform = options.platform ?? process.platform
  let cached: T | null = null
  let loaded = false
  let warnedUnavailable = false

  const canEncrypt = (): boolean => {
    try {
      if (!cipher.isEncryptionAvailable()) return false
      if (platform === 'linux' && cipher.getSelectedStorageBackend?.() === 'basic_text') return false
      return true
    } catch {
      return false
    }
  }

  const removeFiles = (): void => {
    removeFileIfExistsSync(filePath)
    removeFileIfExistsSync(`${filePath}.bak`)
  }

  const readFromDisk = (): T | null => {
    if (!existsSync(filePath)) return null
    if (!canEncrypt()) {
      logger.warn('Colab sign-in is saved on disk but this system cannot decrypt it right now; sign in again if asked.')
      return null
    }
    const envelope = parseEnvelope(readFileSync(filePath, 'utf-8'))
    if (!envelope) {
      logger.warn('Saved Colab sign-in is unreadable and was removed; sign in again.')
      removeFiles()
      return null
    }
    try {
      const value = parse(JSON.parse(cipher.decryptString(Buffer.from(envelope.ciphertext, 'base64'))))
      if (value === null) {
        logger.warn('Saved Colab sign-in has an unexpected shape and was removed; sign in again.')
        removeFiles()
      }
      return value
    } catch (error) {
      // Typical cause: the profile was copied to another Windows user or machine.
      logger.warn(`Saved Colab sign-in could not be decrypted (${describeError(error)}) and was removed; sign in again.`)
      removeFiles()
      return null
    }
  }

  return {
    load: (): T | null => {
      if (!loaded) {
        try {
          cached = readFromDisk()
        } catch (error) {
          logger.error(`Could not read the saved Colab sign-in (${describeError(error)}).`)
          cached = null
        }
        loaded = true
      }
      return cached
    },
    save: (value: T): void => {
      cached = value
      loaded = true
      if (!canEncrypt()) {
        if (!warnedUnavailable) {
          warnedUnavailable = true
          logger.warn('This system offers no credential encryption; the Colab sign-in is kept only until NAM-BOT closes.')
        }
        // Never fall back to plain text; also drop any older file so it cannot outlive this sign-in.
        removeFiles()
        return
      }
      const envelope: Envelope = {
        version: ENVELOPE_VERSION,
        ciphertext: cipher.encryptString(JSON.stringify(value)).toString('base64')
      }
      // No .bak: a backup would keep a signed-out or superseded token on disk.
      atomicWriteFileSync(filePath, `${JSON.stringify(envelope)}\n`, { backup: false })
    },
    clear: (): void => {
      cached = null
      loaded = true
      removeFiles()
    },
    isPersistent: canEncrypt
  }
}

const COLAB_TIERS: readonly ColabTier[] = ['free', 'pro', 'pro_plus', 'unknown']

function parseTier(value: unknown): ColabTier {
  return COLAB_TIERS.find((tier) => tier === value) ?? 'unknown'
}

function parseStoredAccount(value: unknown): ColabAccount | undefined {
  if (!isRecord(value) || typeof value.signedInAt !== 'string') return undefined
  return {
    email: typeof value.email === 'string' ? value.email : null,
    tier: parseTier(value.tier),
    signedInAt: value.signedInAt
  }
}

/** Accepts only a complete token set; anything else reads as "not signed in". */
export function parseColabStoredTokens(value: unknown): ColabStoredTokens | null {
  if (
    !isRecord(value)
    || typeof value.refreshToken !== 'string' || value.refreshToken.length === 0
    || typeof value.accessToken !== 'string'
    || typeof value.accessTokenExpiresAt !== 'number' || !Number.isFinite(value.accessTokenExpiresAt)
  ) {
    return null
  }
  const account = parseStoredAccount(value.account)
  return {
    refreshToken: value.refreshToken,
    accessToken: value.accessToken,
    accessTokenExpiresAt: value.accessTokenExpiresAt,
    scope: typeof value.scope === 'string' ? value.scope : '',
    obtainedAt: typeof value.obtainedAt === 'string' ? value.obtainedAt : new Date(0).toISOString(),
    ...(account ? { account } : {})
  }
}

export interface ColabTokenStoreOptions {
  filePath: string
  cipher: SecretCipher
  logger: SecretStoreLogger
  platform?: NodeJS.Platform
}

/** The token store handed to the Colab service: Google tokens, encrypted in one file in userData. */
export function createColabTokenStore(options: ColabTokenStoreOptions): ColabTokenStore & Pick<EncryptedStore<ColabStoredTokens>, 'isPersistent'> {
  const store = createEncryptedStore<ColabStoredTokens>({ ...options, parse: parseColabStoredTokens })
  return {
    load: store.load,
    save: store.save,
    clear: store.clear,
    isPersistent: store.isPersistent
  }
}