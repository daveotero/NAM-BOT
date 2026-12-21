import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react'

import { TRAINING_LOCATION, type JobTrainingTarget } from '../../shared/training'
import ColabConnectionAction from '../features/colab/ColabConnectionAction'
import { getColabAvailability } from '../features/colab/colab-presentation'
import { canSelectLocation, selectTrainingLocation, TRAINING_TARGETS } from '../features/colab/training-location'
import { useColabStore } from '../state/colab-store'

export default function StatusTrainingLocation(): JSX.Element {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const available = useColabStore(state => state.available)
  const authState = useColabStore(state => state.authState)
  const settings = useColabStore(state => state.settings)
  const ready = useColabStore(state => canSelectLocation(state, 'local'))
  const canUseColab = useColabStore(state => canSelectLocation(state, 'colab'))
  const availability = getColabAvailability({ available, authState, settings })
  const current = settings.trainingLocation
  const disconnected = current !== 'local' && !availability.usable

  useEffect(() => {
    if (!open) return
    const picker = root.current
    const selected = picker?.querySelector<HTMLButtonElement>('[aria-pressed="true"]:enabled')
    const first = picker?.querySelector<HTMLButtonElement>('[aria-pressed]:enabled')
    const initialFocus = selected ?? first
    initialFocus?.focus()
    const dismissOutside = (event: Event): void => {
      if (event.target instanceof Node && !picker?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('focusin', dismissOutside, true)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('focusin', dismissOutside, true)
    }
  }, [open, canUseColab])

  const close = (): void => {
    setOpen(false)
    trigger.current?.focus()
  }
  const choose = async (target: JobTrainingTarget): Promise<void> => {
    close()
    await selectTrainingLocation(target)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.status-picker-options button:enabled'))
      if (!buttons.length) return
      const index = buttons.findIndex(button => button === document.activeElement)
      const next = event.key === 'ArrowDown' ? index + 1 : index <= 0 ? buttons.length - 1 : index - 1
      buttons[next % buttons.length].focus()
    }
  }

  return (
    <div className="status-picker" ref={root} onKeyDown={onKeyDown}>
      <button className="status-default" type="button" ref={trigger} aria-expanded={open}
        aria-controls={open ? 'status-training-location' : undefined} onClick={() => setOpen(!open)}
        title="Change where waiting and new jobs train">
        <span>Training location: {TRAINING_LOCATION[current]}{disconnected && <span className="status-disconnected"> (Colab disconnected)</span>}</span>
        <span aria-hidden="true">{open ? '▾' : '▴'}</span>
      </button>
      {open && (
        <div className="status-picker-options" id="status-training-location" role="group" aria-labelledby="status-picker-label"
          aria-describedby="status-picker-help">
          <strong className="ui-text-body" id="status-picker-label">Training location</strong>
          <span className="ui-text-secondary" id="status-picker-help">Applies to waiting and new jobs. Running jobs stay where they are.</span>
          {TRAINING_TARGETS.map(target => (
            <button key={target} type="button" className={`btn btn-sm ${current === target ? 'btn-blue' : 'btn-secondary'}`}
              disabled={target === 'local' ? !ready : !canUseColab} aria-pressed={current === target}
              aria-describedby={target !== 'local' && availability.reason ? 'status-picker-reason' : undefined}
              onClick={() => void choose(target)}>
              {TRAINING_LOCATION[target]}{current === target && <span aria-hidden="true"> ✓</span>}
            </button>
          ))}
          {canUseColab && <span className="ui-text-secondary">Both uses the next available location. Colab runs upload audio to Google and may use paid compute units.</span>}
          <ColabConnectionAction id="status-picker-reason" availability={availability} />
        </div>
      )}
    </div>
  )
}
