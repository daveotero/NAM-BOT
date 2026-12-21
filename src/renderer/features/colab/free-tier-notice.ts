import type { JobTrainingTarget } from '../../../shared/training'
import type { ColabAuthState } from '../../state/colab-api'

export const FREE_TIER_NOTICE_STORAGE_KEY = 'nam-bot:colab-free-tier-acknowledged'

export const FREE_TIER_NOTICE_TITLE = 'Training on free Colab'

/** Kept to what docs/colab-limits-and-policy.md supports: nothing here promises a run will finish. */
export const FREE_TIER_NOTICE_MESSAGE = 'Free GPUs may be unavailable or stop without warning. Google prioritizes people working in Colab notebooks.'

/** True before the first Colab job a free account, or one of unknown plan, queues from this computer. */
export function needsFreeTierNotice(location: JobTrainingTarget, authState: ColabAuthState): boolean {
  return authState.status === 'signed-in'
    && (authState.account.tier === 'free' || authState.account.tier === 'unknown')
    && location !== 'local'
    && window.localStorage.getItem(FREE_TIER_NOTICE_STORAGE_KEY) !== 'true'
}

export function acknowledgeFreeTierNotice(): void {
  window.localStorage.setItem(FREE_TIER_NOTICE_STORAGE_KEY, 'true')
}
