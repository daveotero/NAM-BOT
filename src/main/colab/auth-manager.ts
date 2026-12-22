// Google sign-in for Colab: holds the tokens, refreshes the access token, notices when a
// new sign-in is needed, and reports all of that as ColabAuthState. Never logs token material.
import type {
  ColabAccount,
  ColabAuthState,
  ColabLogger,
  ColabOAuthClientConfig,
  ColabStoredTokens,
  ColabTier,
  ColabTokenStore
} from '../types/colab'
import { Clock, isCanceled } from './engine-types'
import { describeError, isNetworkError } from './guidance'
import { authorizeWithLoopback, COLAB_SCOPE, refreshAccessToken, revokeToken, StoredTokens, TokenEndpointError } from './oauth'

const ACCESS_TOKEN_REFRESH_MARGIN_MS = 2 * 60_000
// 'openid email' only adds the account's address to the sign-in, so the app can show who is signed in.
export const COLAB_SIGN_IN_SCOPES = [COLAB_SCOPE, 'openid', 'email']

export class ColabAuthError extends Error {
  constructor(message: string, readonly needsReauth: boolean) {
    super(message)
    this.name = 'ColabAuthError'
  }
}

export interface AuthSeams {
  authorize: (args: {
    client: ColabOAuthClientConfig
    scopes: string[]
    openUrl: (url: string) => Promise<void>
    signal: AbortSignal
    onAuthUrl: (url: string) => void
    onGranted: (tokens: StoredTokens) => void
  }) => Promise<StoredTokens>
  refresh: (client: ColabOAuthClientConfig, tokens: StoredTokens) => Promise<StoredTokens>
  revoke: (token: string) => Promise<void>
}

const realSeams: AuthSeams = {
  authorize: authorizeWithLoopback,
  refresh: refreshAccessToken,
  revoke: revokeToken
}

export interface ColabAuthManagerOptions {
  oauthClient: ColabOAuthClientConfig | null
  tokenStore: ColabTokenStore
  openExternal: (url: string) => Promise<void>
  logger: ColabLogger
  clock: Clock
  seams?: Partial<AuthSeams>
}

export class ColabAuthManager {
  private state: ColabAuthState
  private tokens: ColabStoredTokens | null
  private readonly listeners = new Set<(state: ColabAuthState) => void>()
  private readonly seams: AuthSeams
  private signInAbort: AbortController | null = null
  private pendingSignIn: Promise<ColabAuthState> | null = null
  private refreshing: Promise<string> | null = null
  private tierDetector: (() => Promise<ColabTier>) | null = null
  /** Bumped on sign-in and sign-out so a late refresh cannot resurrect old tokens. */
  private generation = 0

  constructor(private readonly options: ColabAuthManagerOptions) {
    this.seams = { ...realSeams, ...options.seams }
    this.tokens = this.loadTokens()
    // A plan saved during a previous app session cannot authorize paid parallelism.
    if (this.tokens?.account) {
      this.tokens = { ...this.tokens, account: { ...this.tokens.account, tier: 'unknown' } }
    }
    this.state = this.tokens ? { status: 'signed-in', account: this.accountOf(this.tokens) } : { status: 'signed-out' }
  }

  private loadTokens(): ColabStoredTokens | null {
    try {
      return this.options.tokenStore.load()
    } catch (error) {
      this.options.logger.warn('Could not read the saved Colab sign-in:', describeError(error))
      return null
    }
  }

  private accountOf(tokens: ColabStoredTokens): ColabAccount {
    return tokens.account ?? { email: null, tier: 'unknown', signedInAt: tokens.obtainedAt }
  }

  private persist(tokens: ColabStoredTokens): void {
    this.tokens = tokens
    try {
      this.options.tokenStore.save(tokens)
    } catch (error) {
      this.options.logger.warn('Could not save the Colab sign-in:', describeError(error))
    }
  }

  private setState(state: ColabAuthState): void {
    this.state = state
    for (const listener of [...this.listeners]) {
      try {
        listener(state)
      } catch (error) {
        this.options.logger.warn('Colab auth listener failed:', describeError(error))
      }
    }
  }

  /** How the tier is read; set by the service once its API client exists. */
  setTierDetector(detector: () => Promise<ColabTier>): void {
    this.tierDetector = detector
  }

  getState(): ColabAuthState {
    return this.state
  }

  /** Invalidates asynchronous runtime lookups even on a repeat sign-in to the same account. */
  getGeneration(): number {
    return this.generation
  }

  onState(listener: (state: ColabAuthState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  isSignedIn(): boolean {
    return this.tokens !== null
  }

  /** The signed-in account's address, when Google gave one at sign-in. */
  getAccountEmail(): string | null {
    return this.tokens ? this.accountOf(this.tokens).email : null
  }

  getTier(): ColabTier {
    return this.tokens ? this.accountOf(this.tokens).tier : 'unknown'
  }

  signIn(requiredEmail?: string): Promise<ColabAuthState> {
    if (this.pendingSignIn) {
      return this.pendingSignIn
    }
    const pending = this.runSignIn(requiredEmail).finally(() => {
      this.pendingSignIn = null
      this.signInAbort = null
    })
    this.pendingSignIn = pending
    return pending
  }

  private async runSignIn(requiredEmail?: string): Promise<ColabAuthState> {
    const client = this.options.oauthClient
    if (!client) {
      this.setState({ status: 'error', message: 'This build of NAM-BOT has no Google sign-in configured, so Colab training is not available.', needsReauth: false })
      return this.state
    }
    const previous = this.state
    const abort = new AbortController()
    this.signInAbort = abort
    try {
      await this.seams.authorize({
        client,
        scopes: COLAB_SIGN_IN_SCOPES,
        openUrl: this.options.openExternal,
        signal: abort.signal,
        onAuthUrl: (authUrl) => this.setState({ status: 'signing-in', authUrl }),
        onGranted: (granted): void => {
          abort.signal.throwIfAborted()
          if (requiredEmail && granted.email?.trim().toLowerCase() !== requiredEmail.trim().toLowerCase()) {
            this.setState({ status: 'error', needsReauth: true,
              message: 'Sign in to the original Google account to reconnect to the running Colab jobs.' })
            return
          }
          this.generation += 1
          const account: ColabAccount = { email: granted.email ?? null, tier: 'unknown', signedInAt: new Date(this.options.clock.now()).toISOString() }
          this.persist({ ...granted, account })
          this.setState({ status: 'signed-in', account })
        }
      })
      if (this.state.status === 'error') return this.state
      this.options.logger.info('Signed in to Google for Colab training')
      await this.refreshTier()
      return this.state
    } catch (error) {
      if (abort.signal.aborted || isCanceled(error)) {
        this.setState(previous)
        return this.state
      }
      this.options.logger.warn('Google sign-in did not complete.')
      this.setState({
        status: 'error',
        message: isNetworkError(error)
          ? 'Could not reach Google to sign in. Check the internet connection and try again.'
          : 'Google sign-in did not complete. Try signing in again.',
        needsReauth: this.tokens === null || (previous.status === 'error' && previous.needsReauth)
      })
      return this.state
    }
  }

  cancelSignIn(): void {
    this.signInAbort?.abort()
  }

  /** Reads the Colab plan of the signed-in account; keeps the last known tier when that fails. */
  async refreshTier(): Promise<ColabTier> {
    const generation = this.generation
    if (!this.tierDetector || !this.tokens) {
      return this.getTier()
    }
    try {
      const tier = await this.tierDetector()
      if (this.tokens && generation === this.generation && tier !== this.accountOf(this.tokens).tier) {
        const account: ColabAccount = { ...this.accountOf(this.tokens), tier }
        this.persist({ ...this.tokens, account })
        if (this.state.status === 'signed-in') {
          this.setState({ status: 'signed-in', account })
        }
      }
    } catch (error) {
      this.options.logger.warn('Could not read the Colab plan:', describeError(error))
    }
    return this.getTier()
  }

  /** Colab keeps answering 401 with a freshly refreshed token: access was removed. */
  requireReauth(): void {
    if (this.tokens && !(this.state.status === 'error' && this.state.needsReauth)) {
      this.setState({ status: 'error', message: 'Google no longer accepts the saved sign-in. Sign in again to keep training on Colab.', needsReauth: true })
    }
  }

  /** Makes the next getAccessToken refresh even if the token has not expired (after an HTTP 401). */
  invalidateAccessToken(): void {
    if (this.tokens) {
      this.tokens = { ...this.tokens, accessTokenExpiresAt: 0 }
    }
  }

  async getAccessToken(): Promise<string> {
    const tokens = this.tokens
    if (!tokens) {
      throw new ColabAuthError('Not signed in to Google', true)
    }
    if (tokens.accessTokenExpiresAt - ACCESS_TOKEN_REFRESH_MARGIN_MS > this.options.clock.now()) {
      return tokens.accessToken
    }
    if (!this.refreshing) {
      this.refreshing = this.refresh(tokens).finally(() => {
        this.refreshing = null
      })
    }
    return await this.refreshing
  }

  private async refresh(tokens: ColabStoredTokens): Promise<string> {
    const client = this.options.oauthClient
    if (!client) {
      throw new ColabAuthError('Google sign-in is not configured in this build', false)
    }
    const generation = this.generation
    try {
      const next = await this.seams.refresh(client, tokens)
      if (generation !== this.generation || !this.tokens) {
        throw new ColabAuthError('Signed out of Google', true)
      }
      this.persist({ ...this.tokens, refreshToken: next.refreshToken, accessToken: next.accessToken, accessTokenExpiresAt: next.accessTokenExpiresAt })
      if (this.state.status === 'error') {
        this.setState({ status: 'signed-in', account: this.accountOf(this.tokens) })
      }
      return next.accessToken
    } catch (error) {
      if (error instanceof ColabAuthError) {
        throw error
      }
      if (error instanceof TokenEndpointError && error.needsReauth) {
        this.options.logger.warn('Google rejected the saved Colab sign-in; a new sign-in is needed')
        if (generation === this.generation) {
          this.setState({ status: 'error', message: 'Google no longer accepts the saved sign-in. Sign in again to keep training on Colab.', needsReauth: true })
        }
        throw new ColabAuthError('Google no longer accepts the saved sign-in', true)
      }
      throw new ColabAuthError(`Could not refresh the Google sign-in: ${describeError(error)}`, false)
    }
  }

  async signOut(): Promise<void> {
    this.cancelSignIn()
    this.generation += 1
    const tokens = this.tokens
    this.tokens = null
    try {
      this.options.tokenStore.clear()
    } catch (error) {
      this.options.logger.warn('Could not remove the saved Colab sign-in:', describeError(error))
    }
    this.setState({ status: 'signed-out' })
    if (tokens) {
      // Best effort: a failed revoke still leaves nothing on this computer.
      await this.seams.revoke(tokens.refreshToken).catch((error: unknown) => {
        this.options.logger.warn('Could not revoke the Google sign-in:', describeError(error))
      })
    }
  }
}
