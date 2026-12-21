import type { JSX } from 'react'

import type { AcceleratorDiagnosticsSummary } from '../../state/store'
import { useColabStore } from '../../state/colab-store'
import { hasNoUsableLocalGpu } from './colab-diagnostics'
import { getColabAvailability } from './colab-presentation'

interface ColabAlternativePanelProps {
  acceleratorDiagnostics: AcceleratorDiagnosticsSummary | null
  onOpenSettings: () => void
}

/** Shown in Diagnostics when this computer has no usable GPU: Colab is the way around it. */
export default function ColabAlternativePanel({ acceleratorDiagnostics, onOpenSettings }: ColabAlternativePanelProps): JSX.Element | null {
  const available = useColabStore((state) => state.available)
  const authState = useColabStore((state) => state.authState)
  const settings = useColabStore((state) => state.settings)

  if (!available || !hasNoUsableLocalGpu(acceleratorDiagnostics)) {
    return null
  }
  const availability = getColabAvailability({ available, authState, settings })

  return (
    <div className="colab-session-panel">
      {availability.usable ? (
        <>
          <p className="ui-text-heading colab-tone-ready">Google Colab is ready</p>
          <p className="ui-text-body">Choose <strong>Google Colab</strong> under <strong>Training location</strong> in the status bar.</p>
        </>
      ) : (
        <>
          <p className="ui-text-heading colab-tone-info">No GPU? Train on Google Colab</p>
          <p className="ui-text-body">
            A free Google account can use a T4 GPU when Google has one; in testing it trained a 200-epoch A2 model in about 26 minutes. NAM-BOT queues, uploads and downloads for you.
          </p>
          <p className="colab-status-message">{availability.reason}</p>
          <div className="colab-actions">
            <button type="button" className="btn btn-sm btn-green" onClick={onOpenSettings}>Set Up Google Colab</button>
          </div>
        </>
      )}
    </div>
  )
}
