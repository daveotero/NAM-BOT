import { needsUploadApproval, type JobTrainingTarget, type TrainingLocationChange } from '../../../shared/training'
import { useAppStore } from '../../state/store'
import { useColabStore, type ColabState } from '../../state/colab-store'
import { getColabAvailability } from './colab-presentation'

export const TRAINING_TARGETS: readonly JobTrainingTarget[] = ['local', 'colab', 'both']

export function canSelectLocation(state: ColabState, target: JobTrainingTarget): boolean {
  return state.loaded && state.available && !state.isSavingSettings && (target === 'local'
    || (!state.isSigningOut && getColabAvailability(state).usable))
}

/** Recheck on activation: the account may have changed while the picker was open. */
export async function selectTrainingLocation(target: JobTrainingTarget): Promise<boolean> {
  const state = useColabStore.getState()
  if (!canSelectLocation(state, target)) return false
  const previous = state.settings.trainingLocation
  const signedInAt = state.authState.status === 'signed-in' ? state.authState.account.signedInAt : undefined
  const approvedJobIds = target === 'local' ? [] : useAppStore.getState().queue
    .filter(job => needsUploadApproval(job, previous, signedInAt))
    .map(job => job.jobId)
  const change: TrainingLocationChange = { previous, location: target, signedInAt, approvedJobIds }
  if (approvedJobIds.length) {
    useColabStore.setState({ pendingLocation: change })
    return true
  }
  return previous === target || state.changeLocation(change)
}
