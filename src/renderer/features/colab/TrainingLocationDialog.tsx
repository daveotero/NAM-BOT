import type { JSX } from 'react'
import { TRAINING_LOCATION } from '../../../shared/training'
import ConfirmDialog from '../../components/ConfirmDialog'
import { useColabStore } from '../../state/colab-store'
import { queueUsageNotice } from './colab-presentation'
import { acknowledgeFreeTierNotice, FREE_TIER_NOTICE_MESSAGE, needsFreeTierNotice } from './free-tier-notice'

export default function TrainingLocationDialog(): JSX.Element | null {
  const change = useColabStore(state => state.pendingLocation)
  const auth = useColabStore(state => state.authState)
  const error = useColabStore(state => state.locationError)
  const usage = useColabStore(state => queueUsageNotice(state.settings, state.authState, state.status, state.gpuOptions))
  const dismiss = (): void => useColabStore.setState({ pendingLocation: null, locationError: null })
  if (error) return <ConfirmDialog isOpen title="Could not change training location" message={error}
    confirmLabel="OK" onConfirm={dismiss} onCancel={dismiss} />
  if (!change) return null
  const count = change.approvedJobIds.length
  const notice = needsFreeTierNotice(change.location, auth)
  const confirm = async (): Promise<void> => {
    if (await useColabStore.getState().changeLocation(change) && notice) acknowledgeFreeTierNotice()
  }
  return <ConfirmDialog isOpen title={`Use ${TRAINING_LOCATION[change.location]} for ${count} waiting ${count === 1 ? 'job' : 'jobs'}?`}
    message={`Colab runs upload training audio to Google and may use paid compute units. Running jobs stay where they are.${notice ? ` ${FREE_TIER_NOTICE_MESSAGE}` : ''}${usage ? ` ${usage}` : ''}`}
    confirmLabel="Change location" onConfirm={() => void confirm()} onCancel={dismiss} />
}
