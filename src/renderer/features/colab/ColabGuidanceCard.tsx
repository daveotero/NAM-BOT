import type { JSX } from 'react'

import type { JobColabGuidance } from '../../../shared/training'
import { getGuidanceSeverityLabel } from './colab-presentation'

/** Guidance from the Colab service: why the app is waiting and what, if anything, to do. */
export default function ColabGuidanceCard({ guidance }: { guidance: JobColabGuidance }): JSX.Element | null {
  // Routine plan tips live behind the phase's info button. Keep all other guidance visible.
  if (guidance.severity === 'info' && (guidance.code === 'units-unknown' || guidance.code === 'free-tier-tips')) return null
  return (
    <div
      className={`colab-guidance colab-guidance-${guidance.severity}`}
      role={guidance.severity === 'error' ? 'alert' : 'status'}
      data-no-card-toggle="true"
    >
      <span className="colab-guidance-severity">{getGuidanceSeverityLabel(guidance.severity)}</span>
      <div className="colab-guidance-text">
        <strong className="colab-guidance-title">{guidance.title}</strong>
        <p className="colab-guidance-body">{guidance.body}</p>
      </div>
    </div>
  )
}
