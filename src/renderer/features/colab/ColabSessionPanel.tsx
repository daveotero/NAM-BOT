import type { JSX } from 'react'

import { useColabStore } from '../../state/colab-store'
import type { ColabSessionStatus } from '../../state/colab-api'
import { colabSessions } from './colab-sessions'
import ColabComputeHelp from './ColabComputeHelp'
import ColabGuidanceCard from './ColabGuidanceCard'
import {
  formatElapsedSince,
  formatNextRetry,
  formatWarmRemaining,
  getColabPhaseLabel,
  getColabPhaseTone,
  getColabStatusDetail,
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
  const status = useColabStore((state) => state.status)
  const expired = useColabStore(state => needsReauth(state.authState))
  if (!available) return null
  const shown = colabSessions(status).filter(session => (session.phase !== 'idle' || session.guidance?.severity === 'error') &&
    !(session.jobId && shownJobIds.includes(session.jobId)))
  if (expired && !shown.length) shown.push(status)
  return <>{shown.map((session, index) => <SessionNotice key={session.runtime?.id ?? session.jobId ?? index}
    status={session} expired={expired && !index} number={shown.length > 1 ? index + 1 : undefined} />)}</>
}

function SessionNotice({ status, expired, number }: {
  status: ColabSessionStatus
  expired: boolean
  number?: number
}): JSX.Element {
  const authState = useColabStore((state) => state.authState)
  const isSignInPending = useColabStore((state) => state.isSignInPending)
  const isReleasing = useColabStore(state => state.releasingRuntimeIds.includes(status.runtime?.id ?? ''))
  const actionError = useColabStore((state) => state.actionError)
  const signIn = useColabStore((state) => state.signIn)
  const cancelSignIn = useColabStore((state) => state.cancelSignIn)
  const releaseRuntime = useColabStore((state) => state.releaseRuntime)

  const blocked = status.guidance?.severity === 'error'
  const nowMs = useNow(Boolean(status.nextRetryAt || status.warmUntil || status.runtime))

  const signingIn = isSignInPending || authState.status === 'signing-in'
  const retry = formatNextRetry(status.nextRetryAt, nowMs)
  const warm = status.phase === 'keeping-warm' ? formatWarmRemaining(status.warmUntil, nowMs) : null
  const elapsed = formatElapsedSince(status.runtime?.startedAt, nowMs)
  const releaseId = !status.jobId && (status.phase === 'keeping-warm' || status.phase === 'error') && status.runtime?.id
  const detail = expired ? 'Sign in with Google again to keep training on Colab.'
    : getColabStatusDetail(status.phase, getColabStatusMessage(status), status.runtime?.gpu)

  return (
    <section className="colab-session-panel" aria-label="Google Colab session">
      <div className="colab-session-header">
        <div className="colab-status-line">
          <span className="meta-label">Google Colab{number ? ` ${number}` : ''}</span>
          <div className="colab-phase-group">
            <span className={`colab-phase colab-tone-${expired ? 'error' : blocked ? 'error' : getColabPhaseTone(status.phase)}`}>
              {expired ? 'Sign-in expired' : blocked ? 'Needs attention' : getColabPhaseLabel(status.phase)}
            </span>
            {status.runtime && <ColabComputeHelp free={status.guidance?.code === 'free-tier-tips'} />}
          </div>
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
          {releaseId && (
            <button type="button" className="btn btn-sm btn-secondary" disabled={isReleasing}
              title="Release this idle GPU now. Other Colab sessions keep running."
              onClick={() => void releaseRuntime(releaseId)}>
              {isReleasing ? 'Releasing' : 'Release Now'}
            </button>
          )}
        </div>
      </div>
      {detail && <p className="colab-status-message">{detail}</p>}
      {status.guidance && <ColabGuidanceCard guidance={status.guidance} />}
      {actionError && <p role="alert" className="operation-error">{actionError}</p>}
    </section>
  )
}
