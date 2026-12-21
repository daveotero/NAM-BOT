import type { JSX } from 'react'

import type { JobRuntimeState } from '../../../shared/training'
import { useColabStore } from '../../state/colab-store'
import ColabGuidanceCard from './ColabGuidanceCard'
import { formatNextRetry, getColabPhaseLabel, getColabPhaseTone } from './colab-presentation'
import { getJobColabView, type JobColabView } from './job-colab-view'
import { useNow } from './useNow'

interface ColabJobStatusViewProps {
  view: JobColabView
  nowMs: number
}

export function ColabJobStatusView({ view, nowMs }: ColabJobStatusViewProps): JSX.Element {
  const { live } = view
  const retry = live ? formatNextRetry(live.nextRetryAt, nowMs) : null
  return (
    <div className="colab-job-status">
      <div className="colab-status-line">
        <span className="meta-label">Google Colab</span>
        {live && <span className={`colab-phase colab-tone-${getColabPhaseTone(live.phase)}`}>{getColabPhaseLabel(live.phase)}</span>}
        {view.gpu && <span>{view.gpu} GPU</span>}
        {retry && <span className="colab-countdown">{retry}</span>}
        {live && live.phase === 'waiting-for-capacity' && live.attempt > 0 && <span>Attempt {live.attempt}</span>}
        {live && live.phase === 'reconnecting' && live.attempt > 0 && <span>Reconnect attempt {live.attempt}</span>}
        {live && live.phase !== 'reconnecting' && live.reconnectCount > 0 && <span>Reconnected {live.reconnectCount}x</span>}
      </div>
      {live && <p className="colab-status-message">{live.message}</p>}
      {view.fallback && <p className="colab-status-message">{view.fallback.headline}: {view.fallback.reason}</p>}
      {live?.guidance && <ColabGuidanceCard guidance={live.guidance} />}
    </div>
  )
}

/** The Colab part of a job card. Renders nothing for local jobs. */
export default function ColabJobStatus({ runtime }: { runtime: JobRuntimeState }): JSX.Element | null {
  const session = useColabStore((state) => state.status)
  const view = getJobColabView(runtime, session)
  const nowMs = useNow(Boolean(view?.live?.nextRetryAt))
  return view ? <ColabJobStatusView view={view} nowMs={nowMs} /> : null
}
