import type { NamBotApi } from '../../preload/index'
import type { ColabSessionStatus } from '../../main/types/colab'

export { DEFAULT_COLAB_SETTINGS } from '../../main/types/colab'
export type {
  ColabAccount,
  ColabAuthState,
  ColabGpuOption,
  ColabGuidance,
  ColabSessionPhase,
  ColabSessionStatus,
  ColabSettings,
  ColabTier
} from '../../main/types/colab'

export type ColabRendererApi = NamBotApi['colab']

/**
 * The Colab bridge, or null when there is none (an older preload, a unit test), so screens
 * can say Colab is unavailable instead of throwing.
 */
export function getColabApi(): ColabRendererApi | null {
  if (typeof window === 'undefined') {
    return null
  }
  const bridge: Partial<NamBotApi> | undefined = window.namBot
  return bridge?.colab ?? null
}

export function createIdleColabStatus(updatedAt: string = new Date(0).toISOString()): ColabSessionStatus {
  return {
    phase: 'idle',
    jobId: null,
    runtime: null,
    message: '',
    guidance: null,
    nextRetryAt: null,
    attempt: 0,
    reconnectCount: 0,
    warmUntil: null,
    updatedAt
  }
}
