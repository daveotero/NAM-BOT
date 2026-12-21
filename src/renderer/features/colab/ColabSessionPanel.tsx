import type { JSX } from 'react'

import { useColabStore } from '../../state/colab-store'
import ColabGuidanceCard from './ColabGuidanceCard'
import {
  formatElapsedSince,
  formatNextRetry,
  formatWarmRemaining,
  getColabPhaseLabel,
  getColabPhaseTone,
  getColabStatusMessage,
  needsReauth
} from './colab-presentation'
import { useNow } from './useNow'

interface ColabSessionPanelProps {
  /** Jobs whose own cards on this screen already show the session; the panel does not repeat them. */
  shownJobIds: readonly string[]
}

/**
 * The state of the Google GPU itself, for what no job card shows: a GPU kept warm between
 * jobs, a problem with no job attached, or an expired sign-in.
 */
export default function ColabSessionPanel({ shownJobIds }: ColabSessionPanelProps): JSX.Element | null {
  const available = useColabStore((state) => state.available)
  const authState = useColabStore((state) => state.authState)
  const status = useColabStore((state) => state.status)
  const isSignInPending = useColabStore((state) => state.isSignInPending)
  const isReleasing = useColabStore((state) => state.isReleasing)
  const actionError = useColabStore((state) => state.actionError)
  const signIn = useColabStore((state) => state.signIn)
  const cancelSignIn = useColabStore((state) => state.cancelSignIn)
  const releaseRuntime = useColabStore((state) => state.releaseRuntime)

  const expired = needsReauth(authState)
  const sessionShownOnCard = status.jobId !== null && shownJobIds.includes(status.jobId)
  // A blocking problem is shown even when no GPU or job is involved any more.
  const blocked = status.guidance?.severity === 'error'
  const showSession = (status.phase !== 'idle' || blocked) && !sessionShownOnCard
  const nowMs = useNow(showSession && Boolean(status.nextRetryAt || status.warmUntil || status.runtime))

  if (!available || (!expired && !showSession)) {
    return null
  }

  const signingIn = isSignInPending || authState.status === 'signing-in'
  const retry = formatNextRetry(status.nextRetryAt, nowMs)
  const warm = status.phase === 'keeping-warm' ? formatWarmRemaining(status.warmUntil, nowMs) : null
  const elapsed = formatElapsedSince(status.runtime?.startedAt, nowMs)
  const canRelease = status.runtime !== null && (status.phase === 'keeping-warm' || status.phase === 'error')

  return (
    <section className="colab-session-panel" aria-label="Google Colab session">
      <div className="colab-session-header">
        <div className="colab-status-line">
          <span className="meta-label">Google Colab</span>
          <span className={`colab-phase colab-tone-${expired ? 'error' : blocked ? 'error' : getColabPhaseTone(status.phase)}`}>
            {expired ? 'Sign-in expired' : blocked ? 'Needs attention' : getColabPhaseLabel(status.phase)}
          </span>
          {status.runtime && <span>{status.runtime.gpu} GPU{elapsed ? `, ${elapsed}` : ''}</span>}
          {retry && <span className="colab-countdown">{retry}</span>}
          {warm && <span className="colab-countdown">{warm}</span>}
        </div>
        <div className="colab-actions">
          {expired && (
            <button type="button" className="btn btn-sm btn-gold" disabled={signingIn} onClick={() => void signIn()}>
              {signingIn ? 'Waiting for Google' : 'Sign In Again'}
            </button>
          )}
          {expired && signingIn && (
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void cancelSignIn()}>Cancel</button>
          )}
          {canRelease && (
            <button type="button" className="btn btn-sm btn-secondary" disabled={isReleasing}
              title="Give the Google GPU back now. The next Colab job asks for a new one."
              onClick={() => void releaseRuntime()}>
              {isReleasing ? 'Releasing' : 'Release Now'}
            </button>
          )}
        </div>
      </div>
      <p className="colab-status-message">
        {expired ? 'Sign in with Google again to keep training on Colab.' : getColabStatusMessage(status)}
      </p>
      {status.guidance && <ColabGuidanceCard guidance={status.guidance} />}
      {actionError && <p role="alert" className="operation-error">{actionError}</p>}
    </section>
  )
}
