import type { JSX } from 'react'

import type { JobTrainingTarget } from '../../../shared/training'
import { useColabStore } from '../../state/colab-store'
import { getColabAvailability, getUnitRateHint } from './colab-presentation'

interface TrainingTargetFieldProps {
  value: JobTrainingTarget
  onChange: (value: JobTrainingTarget) => void
}

/** "Train on" in the job editor: this computer, or a Google GPU. */
export default function TrainingTargetField({ value, onChange }: TrainingTargetFieldProps): JSX.Element {
  const available = useColabStore((state) => state.available)
  const authState = useColabStore((state) => state.authState)
  const settings = useColabStore((state) => state.settings)
  const gpuOptions = useColabStore((state) => state.gpuOptions)
  const availability = getColabAvailability({ available, authState, settings })
  const unitRate = value === 'colab' && authState.status === 'signed-in'
    ? getUnitRateHint(gpuOptions, settings.preferredGpu, authState.account.tier)
    : null

  return (
    <div className="property-row">
      <span className="form-label" id="job-training-target-label">Train on</span>
      <div className="property-control">
        <div className="toggle-group job-mode-controls" role="group" aria-labelledby="job-training-target-label">
          <button type="button" className={`btn btn-sm ${value === 'local' ? 'btn-blue' : 'btn-secondary'}`}
            title="Train with the Conda environment on this computer."
            aria-pressed={value === 'local'} onClick={() => onChange('local')}>
            This computer
          </button>
          <button type="button" className={`btn btn-sm ${value === 'colab' ? 'btn-green' : 'btn-secondary'}`}
            title="NAM-BOT trains on a Google GPU and downloads the model here. No GPU needed on this computer."
            aria-pressed={value === 'colab'} aria-describedby={availability.reason ? 'job-training-target-reason' : undefined}
            disabled={!availability.usable && value !== 'colab'} onClick={() => onChange('colab')}>
            Google Colab
          </button>
        </div>
        {unitRate && <p className="property-hint">{unitRate}</p>}
        {availability.reason && (
          <p id="job-training-target-reason" className="property-hint">
            {availability.reason} {availability.fix !== 'update-app' && <a className="colab-link" href="#/settings">Open Settings</a>}
          </p>
        )}
      </div>
    </div>
  )
}
