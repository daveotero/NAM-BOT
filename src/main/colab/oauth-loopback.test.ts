import { afterEach, describe, expect, it, vi } from 'vitest'
import { authorizeWithLoopback } from './oauth'

const localFetch = globalThis.fetch

describe('local Google sign-in response', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each(['success', 'denied', 'exchange failed', 'missing refresh', 'canceled', 'rejected grant'])('renders a safe page: %s', async (scenario) => {
    const abort = new AbortController()
    const steps: string[] = []
    let page: Promise<Response> | undefined
    vi.stubGlobal('fetch', async (): Promise<Response> => {
      steps.push('exchange')
      if (scenario === 'canceled') abort.abort()
      return new Response(JSON.stringify({
        access_token: 'fake-access', expires_in: 600, error_description: 'sensitive-description',
        refresh_token: scenario === 'missing refresh' ? undefined : 'fake-refresh'
      }), { status: scenario === 'exchange failed' ? 400 : 200 })
    })
    const flow = authorizeWithLoopback({
      client: { clientId: 'fake-client', clientSecret: 'fake-secret' },
      scopes: ['test'], signal: abort.signal, timeoutMs: 3000,
      openUrl: (url): void => {
        const params = new URL(url).searchParams
        const callback = new URL(params.get('redirect_uri') ?? '')
        expect(callback.hostname).toBe('127.0.0.1')
        callback.searchParams.set('state', params.get('state') ?? '')
        if (scenario === 'denied') callback.searchParams.set('error', '<script>sensitive-error</script>')
        else callback.searchParams.set('code', 'fake-code')
        page = localFetch(callback).then(response => {
          steps.push('page')
          return response
        })
      },
      onGranted: (): void => {
        steps.push('grant')
        if (scenario === 'rejected grant') throw new Error('sensitive-failure')
      }
    })
    const success = scenario === 'success'
    if (success) await flow
    else await expect(flow).rejects.toThrow()
    if (!page) throw new Error('No callback page')
    const response = await page
    expect(response.ok).toBe(success)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const html = await response.text()
    expect(html).toContain('nam-bot-wordmark')
    expect(html).toContain('data:font/woff2;base64,')
    expect(html).not.toMatch(/fake-|sensitive-|<script>/)
    expect(html.includes('Signed in to Google Colab')).toBe(success)
    if (success) expect(steps).toEqual(['exchange', 'grant', 'page'])
    if (scenario === 'denied') expect(steps).toEqual(['page'])
  })
})
