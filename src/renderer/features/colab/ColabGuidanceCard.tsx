import type { JSX } from 'react'

import type { ColabGuidance } from '../../state/colab-api'
import { getGuidanceSeverityLabel } from './colab-presentation'

/** Guidance from the Colab service: why the app is waiting and what, if anything, to do. */
export default function ColabGuidanceCard({ guidance }: { guidance: Pick<ColabGuidance, 'severity' | 'title' | 'body'> }): JSX.Element {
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
