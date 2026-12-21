import { describe, expect, it } from 'vitest'
import type { ColabAuthState } from '../types/colab'
import { ColabAuthError, ColabAuthManager } from './auth-manager'
import { readIdTokenEmail, TokenEndpointError } from './oauth'
import { FakeClock } from './testing/fake-colab'
import { createFakeAuth, FakeAuth, MemoryTokenStore, signedInTokens, silentLogger } from './testing/harness'

function setup(options: { signedIn?: boolean; expired?: boolean; client?: boolean } = {}): {
  clock: FakeClock
  store: MemoryTokenStore
  fake: FakeAuth
  manager: ColabAuthManager
  states: ColabAuthState[]
  opened: string[]
} {
  const clock = new FakeClock()
  const store = new MemoryTokenStore(options.signedIn === false ? null : signedInTokens(clock, options.expired ? -1 : 3_600_000))
  const fake = createFakeAuth(clock)
  const opened: string[] = []
  const manager = new ColabAuthManager({
    oauthClient: options.client === false ? null : { clientId: 'id', clientSecret: 'secret' },
    tokenStore: store,
    openExternal: async (url): Promise<void> => {
      opened.push(url)
    },
    logger: silentLogger,
    clock,
    seams: fake.seams
  })
  const states: ColabAuthState[] = []
  manager.onState((state) => states.push(state))
  return { clock, store, fake, manager, states, opened }
}

describe('ColabAuthManager', () => {
  it('starts signed in from saved tokens and signed out without them', () => {
    expect(setup().manager.getState()).toMatchObject({ status: 'signed-in', account: { email: null, tier: 'unknown' } })
    expect(setup({ signedIn: false }).manager.getState()).toEqual({ status: 'signed-out' })
  })

  it('returns the saved access token while it is valid', async () => {
    const { manager, fake } = setup()
    expect(await manager.getAccessToken()).toBe('access-0')
    expect(fake.refreshes).toBe(0)
  })

  it('refreshes once for concurrent callers and saves the new token', async () => {
    const { manager, fake, store, clock } = setup({ expired: true })
    const tokens = await Promise.all([manager.getAccessToken(), manager.getAccessToken(), manager.getAccessToken()])
    expect(tokens).toEqual(['access-1', 'access-1', 'access-1'])
    expect(fake.refreshes).toBe(1)
    expect(store.tokens?.accessToken).toBe('access-1')
    // Refreshes again two minutes before the token expires.
    await clock.advance(3_600_000 - 60_000)
    expect(await manager.getAccessToken()).toBe('access-2')
  })

  it('refreshes after an HTTP 401 invalidated the token', async () => {
    const { manager, fake } = setup()
    manager.invalidateAccessToken()
    expect(await manager.getAccessToken()).toBe('access-1')
    expect(fake.refreshes).toBe(1)
  })

  it('reports needsReauth when Google rejects the refresh token, and recovers with a new sign-in', async () => {
    const { manager, fake, states, clock } = setup({ expired: true })
    fake.refreshMode = 'invalid_grant'
    await expect(manager.getAccessToken()).rejects.toMatchObject({ name: 'ColabAuthError', needsReauth: true })
    expect(manager.getState()).toMatchObject({ status: 'error', needsReauth: true })

    const signIn = manager.signIn()
    await clock.flush()
    fake.completeSignIn('user@example.com')
    expect(await signIn).toMatchObject({ status: 'signed-in', account: { email: 'user@example.com' } })
    fake.refreshMode = 'ok'
    expect(await manager.getAccessToken()).toBe('access-new')
    expect(states.map((state) => state.status)).toEqual(['error', 'signing-in', 'signed-in'])
  })

  it('treats a failed refresh request as a network problem, not as signed out', async () => {
    const { manager, fake } = setup({ expired: true })
    fake.refreshMode = 'offline'
    const error = await manager.getAccessToken().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ColabAuthError)
    expect(error).toMatchObject({ needsReauth: false })
    expect(manager.getState().status).toBe('signed-in')
    fake.refreshMode = 'ok'
    expect(await manager.getAccessToken()).toBe('access-2')
  })

  it('fails getAccessToken when signed out', async () => {
    await expect(setup({ signedIn: false }).manager.getAccessToken()).rejects.toMatchObject({ needsReauth: true })
  })

  it('shows the sign-in URL while waiting and reads the plan afterwards', async () => {
    const { manager, fake, states, store, clock } = setup({ signedIn: false })
    manager.setTierDetector(async () => 'free')
    const signIn = manager.signIn()
    expect(manager.signIn()).toBe(signIn)
    await clock.flush()
    expect(states[0]).toMatchObject({ status: 'signing-in', authUrl: expect.stringContaining('accounts.google.com') })
    fake.completeSignIn()
    expect(await signIn).toMatchObject({ status: 'signed-in', account: { email: null, tier: 'free' } })
    expect(store.tokens?.account?.tier).toBe('free')
    expect(fake.authorizeCalls).toBe(1)
  })

  it('goes back to the previous state when the sign-in is canceled', async () => {
    const signedOut = setup({ signedIn: false })
    const first = signedOut.manager.signIn()
    await signedOut.clock.flush()
    signedOut.manager.cancelSignIn()
    expect(await first).toEqual({ status: 'signed-out' })

    const signedIn = setup()
    const second = signedIn.manager.signIn()
    await signedIn.clock.flush()
    signedIn.manager.cancelSignIn()
    expect((await second).status).toBe('signed-in')
    expect(signedIn.store.tokens?.refreshToken).toBe('refresh-1')
  })

  it('reports a failed sign-in and a build without a Google client', async () => {
    const { manager, fake, clock } = setup({ signedIn: false })
    const signIn = manager.signIn()
    await clock.flush()
    fake.failSignIn('Google sign-in failed: access_denied')
    expect(await signIn).toMatchObject({ status: 'error', needsReauth: true, message: expect.not.stringContaining('access_denied') })

    const noClient = setup({ signedIn: false, client: false })
    expect(await noClient.manager.signIn()).toMatchObject({ status: 'error', needsReauth: false })
    expect(noClient.fake.authorizeCalls).toBe(0)
  })

  it('signs out: forgets and revokes the tokens, and a late refresh cannot bring them back', async () => {
    const { manager, fake, store } = setup({ expired: true })
    const pending = manager.getAccessToken().catch((caught: unknown) => caught)
    await manager.signOut()
    expect(await pending).toBeInstanceOf(ColabAuthError)
    expect(store.tokens).toBeNull()
    expect(fake.revoked).toEqual(['refresh-1'])
    expect(manager.getState()).toEqual({ status: 'signed-out' })
    expect(manager.isSignedIn()).toBe(false)
  })

  it('marks the sign-in as rejected when Colab keeps answering 401', () => {
    const { manager, states } = setup()
    manager.requireReauth()
    manager.requireReauth()
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ status: 'error', needsReauth: true })
  })
})

describe('OAuth helpers', () => {
  it('knows which token errors need a new sign-in', () => {
    expect(new TokenEndpointError('x', 'invalid_grant', 400).needsReauth).toBe(true)
    expect(new TokenEndpointError('x', 'http_503', 503).needsReauth).toBe(false)
  })

  it('reads the email from an ID token and nothing from junk', () => {
    const payload = Buffer.from(JSON.stringify({ email: 'user@example.com', sub: '1' })).toString('base64url')
    expect(readIdTokenEmail(`header.${payload}.signature`)).toBe('user@example.com')
    expect(readIdTokenEmail('junk')).toBeNull()
    expect(readIdTokenEmail(undefined)).toBeNull()
  })
})
