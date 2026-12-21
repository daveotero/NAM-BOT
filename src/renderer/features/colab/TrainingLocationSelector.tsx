import type { JSX } from 'react'

import { TRAINING_LOCATION, type JobTrainingTarget } from '../../../shared/training'
import { BOTH_TRAINING_HINT } from './colab-presentation'
import { TRAINING_TARGETS } from './training-location'

interface TrainingLocationSelectorProps {
  id: string
  value: JobTrainingTarget
  onChange: (target: JobTrainingTarget) => void
  canUseColab: boolean
  disabled?: boolean
  reasonId?: string
}

const help = {
  local: 'Train with the Conda environment on this computer.',
  colab: 'NAM-BOT trains on a Google GPU and downloads the model here. No GPU needed on this computer.',
  both: BOTH_TRAINING_HINT
}

export default function TrainingLocationSelector({
  id, value, onChange, canUseColab, disabled = false, reasonId
}: TrainingLocationSelectorProps): JSX.Element {
  return (
    <div id={id} className="toggle-group job-mode-controls training-location" role="group" aria-labelledby={`${id}-label`}>
      {TRAINING_TARGETS.map(target => {
        const selected = target === value
        const remote = target !== 'local'
        const unavailable = disabled || (remote && !canUseColab)
        const color = selected ? (remote ? 'btn-green' : 'btn-blue') : 'btn-secondary'
        return (
          <button key={target} type="button" className={`btn btn-sm ${color}`} title={help[target]}
            aria-pressed={selected} aria-describedby={remote ? reasonId : undefined}
            disabled={unavailable} onClick={() => onChange(target)}>
            {TRAINING_LOCATION[target]}{selected && unavailable && <span aria-hidden="true"> ✓</span>}
          </button>
        )
      })}
    </div>
  )
}
