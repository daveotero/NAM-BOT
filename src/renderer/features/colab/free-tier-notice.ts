import type { JobSpec } from '../../../shared/training'
import type { ColabAuthState } from '../../state/colab-api'

export const FREE_TIER_NOTICE_STORAGE_KEY = 'nam-bot:colab-free-tier-acknowledged'

export const FREE_TIER_NOTICE_TITLE = 'Training on free Colab'

/** Kept to what docs/colab-limits-and-policy.md supports: nothing here promises a run will finish. */
export const FREE_TIER_NOTICE_MESSAGE = 'Google limits free Colab GPUs. It may refuse one, or stop a run at any time without warning, '
  + 'and it gives priority to people working in Colab notebooks. NAM-BOT retries or resumes by itself where it can, but a run is not guaranteed to finish. '
  + 'Paid Colab compute units remove the free-tier restrictions and make runs more dependable, though no plan guarantees a GPU.'

/** True before the first Colab job a free account, or one of unknown plan, queues from this computer. */
export function needsFreeTierNotice(jobs: readonly JobSpec[], authState: ColabAuthState): boolean {
  return authState.status === 'signed-in'
    && (authState.account.tier === 'free' || authState.account.tier === 'unknown')
    && jobs.some((job) => job.trainingTarget === 'colab')
    && window.localStorage.getItem(FREE_TIER_NOTICE_STORAGE_KEY) !== 'true'
}

export function acknowledgeFreeTierNotice(): void {
  window.localStorage.setItem(FREE_TIER_NOTICE_STORAGE_KEY, 'true')
}
