import type { JSX } from 'react'

import type { JobRuntimeState } from '../../../shared/training'
import { useColabStore } from '../../state/colab-store'
import ColabComputeHelp from './ColabComputeHelp'
import ColabGuidanceCard from './ColabGuidanceCard'
import { formatNextRetry, getColabPhaseLabel, getColabPhaseTone, getColabStatusDetail } from './colab-presentation'
import { getJobColabView, runtimeLocation, type JobColabView } from './job-colab-view'
import { isActiveRuntime } from '../jobs/job-helpers'
import { useNow } from './useNow'

interface ColabJobStatusViewProps {
  view: JobColabView
  nowMs: number
  location?: string
}

export function ColabJobStatusView({ view, nowMs, location }: ColabJobStatusViewProps): JSX.Element {
  const { live } = view
  const retry = live ? formatNextRetry(live.nextRetryAt, nowMs) : null
  const detail = live && getColabStatusDetail(live.phase, live.message, view.gpu)
  return (
    <div className="colab-job-status">
      <div className="colab-status-line">
        <span className="meta-label">{location ?? (view.fallback ? 'This computer' : 'Google Colab')}</span>
        {live && <div className="colab-phase-group">
          <span className={`colab-phase colab-tone-${getColabPhaseTone(live.phase)}`}>{getColabPhaseLabel(live.phase)}</span>
          <ColabComputeHelp free={live.guidance?.code === 'free-tier-tips'} />
        </div>}
        {!location && view.gpu && <span>{view.gpu} GPU</span>}
        {retry && <span className="colab-countdown">{retry}</span>}
        {live && live.phase === 'waiting-for-capacity' && live.attempt > 0 && <span>Attempt {live.attempt}</span>}
        {live && live.phase === 'reconnecting' && live.attempt > 0 && <span>Reconnect attempt {live.attempt}</span>}
        {live && live.phase !== 'reconnecting' && live.reconnectCount > 0 && <span>Reconnected {live.reconnectCount}x</span>}
      </div>
      {detail && <p className="colab-status-message">{detail}</p>}
      {view.fallback && <p className="colab-status-message">{view.fallback.headline}: {view.fallback.reason}</p>}
      {live?.guidance && <ColabGuidanceCard guidance={live.guidance} />}
    </div>
  )
}

/** Show the actual training location on active cards, plus Colab progress and guidance. */
export default function ColabJobStatus({ runtime }: { runtime: JobRuntimeState }): JSX.Element | null {
  const session = useColabStore((state) => state.status)
  const view = getJobColabView(runtime, session)
  const nowMs = useNow(Boolean(view?.live?.nextRetryAt))
  const location = runtime.status === 'queued' && runtime.trainingTarget === 'both'
    ? 'Both · Next available location'
    : isActiveRuntime(runtime.status) ? runtimeLocation(runtime, session) : undefined
  if (view) return <ColabJobStatusView view={view} nowMs={nowMs} location={location} />
  return location ? <div className="queue-card-stat-row"><span className="queue-card-stat">{location}</span></div> : null
}
