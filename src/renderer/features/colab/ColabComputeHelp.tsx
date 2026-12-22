import { useId, type JSX } from 'react'

import { COLAB_RESOURCES_URL } from '../../../shared/colab-links'

interface ColabComputeHelpProps {
  free?: boolean
  showRateNote?: boolean
}

export default function ColabComputeHelp({ free, showRateNote }: ColabComputeHelpProps): JSX.Element {
  const id = useId()
  return (
    <>
      <button type="button" className="colab-info" aria-label="About compute unit balance"
        popoverTarget={id} aria-controls={id}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="8" cy="8" r="6.5" />
          <path d="M8 7v4.5M8 4.5V6" />
        </svg>
      </button>
      <div id={id} popover="auto" className="colab-compute-help ui-text-body" data-no-card-toggle="true">
        <p>{free
          ? 'Google can interrupt free sessions. Keep NAM-BOT open and your computer awake and online.'
          : 'Paid plans use compute units while a GPU is assigned. NAM-BOT can’t see your balance.'}
          {showRateNote && ' Hourly rates are estimates.'}</p>
        <p><a className="colab-link" href={COLAB_RESOURCES_URL} target="_blank" rel="noopener noreferrer">Check in Colab</a>
          {' → Runtime → View resources. Use the same Google account as NAM-BOT.'}</p>
      </div>
    </>
  )
}
