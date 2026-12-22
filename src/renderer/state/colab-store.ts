import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { TrainingLocationChange } from '../../shared/training'

import {
  DEFAULT_COLAB_SETTINGS,
  createIdleColabStatus,
  getColabApi,
  type ColabAuthState,
  type ColabGpuOption,
  type ColabRendererApi,
  type ColabSessionStatus,
  type ColabSettings
} from './colab-api'

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface ColabState {
  /** False when this build has no Colab bridge; every action is then a no-op. */
  available: boolean
  /** True once the first auth state, status and settings have been read. */
  loaded: boolean
  authState: ColabAuthState
  status: ColabSessionStatus
  settings: ColabSettings
  gpuOptions: ColabGpuOption[]
  isLoadingGpuOptions: boolean
  gpuOptionsError: string | null
  /** A sign-in started from this window is still waiting for Google. */
  isSignInPending: boolean
  isSigningOut: boolean
  releasingRuntimeIds: string[]
  isSavingSettings: boolean
  /** The last account or runtime action that failed, in words for the user. */
  actionError: string | null
  settingsError: string | null
  pendingLocation: TrainingLocationChange | null
  locationError: string | null
  changeLocation: (change: TrainingLocationChange) => Promise<boolean>

  /** Reads the current state and follows pushed updates. Returns the unsubscribe function. */
  connect: () => () => void
  signIn: () => Promise<void>
  cancelSignIn: () => Promise<void>
  signOut: () => Promise<void>
  releaseRuntime: (runtimeId: string) => Promise<void>
  loadGpuOptions: () => Promise<void>
  saveSettings: (settings: ColabSettings) => Promise<void>
  clearActionError: () => void
}

export type ColabStore = UseBoundStore<StoreApi<ColabState>>

/** The API is passed in so the store can be tested without a window or Electron. */
export function createColabStore(getApi: () => ColabRendererApi | null): ColabStore {
  // A pushed update is newer than the answer to a read that was already on its way.
  let authRevision = 0
  let statusRevision = 0
  let settingsRevision = 0
  let gpuRevision = 0

  return create<ColabState>((set, get) => {
    const applyAuthState = (authState: ColabAuthState): void => {
      authRevision += 1
      const previous = get().authState
      set({ authState })
      if (authState.status === 'signed-in') {
        if (previous.status !== 'signed-in' || previous.account.signedInAt !== authState.account.signedInAt ||
          previous.account.tier !== authState.account.tier || get().gpuOptions.length === 0) {
          void get().loadGpuOptions()
        }
      } else if (authState.status === 'signed-out') {
        gpuRevision += 1
        set({ gpuOptions: [], gpuOptionsError: null, isLoadingGpuOptions: false })
      }
    }

    const applyStatus = (status: ColabSessionStatus): void => {
      statusRevision += 1
      set({ status })
    }

    return {
      available: getApi() !== null,
      loaded: false,
      authState: { status: 'signed-out' },
      status: createIdleColabStatus(),
      settings: DEFAULT_COLAB_SETTINGS,
      gpuOptions: [],
      isLoadingGpuOptions: false,
      gpuOptionsError: null,
      isSignInPending: false,
      isSigningOut: false,
      releasingRuntimeIds: [],
      isSavingSettings: false,
      actionError: null,
      settingsError: null,
      pendingLocation: null,
      locationError: null,
      changeLocation: async change => {
        if (get().isSavingSettings) return false
        settingsRevision += 1
        set({ pendingLocation: null, locationError: null, isSavingSettings: true })
        try {
          const settings = await window.namBot.jobs.changeTrainingLocation(change)
          set({ settings })
          return true
        } catch (error) {
          set({ locationError: getErrorMessage(error) })
          return false
        } finally {
          set({ isSavingSettings: false })
        }
      },

      connect: () => {
        const api = getApi()
        set({ available: api !== null })
        if (!api) {
          set({ loaded: true })
          return () => undefined
        }

        let connected = true
        const unsubscribeStatus = api.onStatus((status) => {
          if (connected) applyStatus(status)
        })
        const unsubscribeAuth = api.onAuthState((state) => {
          if (connected) applyAuthState(state)
        })

        const authAtStart = authRevision
        const statusAtStart = statusRevision
        const settingsAtStart = settingsRevision
        void Promise.allSettled([api.getAuthState(), api.getStatus(), api.getSettings()]).then(([auth, status, settings]) => {
          if (!connected) return
          if (auth.status === 'fulfilled' && authRevision === authAtStart) {
            applyAuthState(auth.value)
          }
          if (status.status === 'fulfilled' && statusRevision === statusAtStart) {
            applyStatus(status.value)
          }
          if (settings.status === 'fulfilled' && settingsRevision === settingsAtStart) {
            set({ settings: settings.value })
          }
          const failure = [auth, status, settings].find((result) => result.status === 'rejected')
          set({
            loaded: true,
            actionError: failure && failure.status === 'rejected'
              ? `Could not read the Google Colab state: ${getErrorMessage(failure.reason)}`
              : get().actionError
          })
        })

        return () => {
          connected = false
          unsubscribeStatus()
          unsubscribeAuth()
        }
      },

      signIn: async () => {
        const api = getApi()
        if (!api || get().isSignInPending) return
        set({ isSignInPending: true, actionError: null })
        try {
          const revision = authRevision
          const result = await api.signIn()
          // The pushed state for the same sign-in may already have arrived; both agree.
          if (authRevision === revision || get().authState.status === 'signing-in') {
            applyAuthState(result)
          }
          // Someone who signs in wants to use Colab: do not make them find a second switch.
          if (result.status === 'signed-in' && !get().settings.enabled) {
            await get().saveSettings({ ...get().settings, enabled: true })
          }
        } catch (error) {
          set({ actionError: `Google sign-in failed: ${getErrorMessage(error)}` })
        } finally {
          set({ isSignInPending: false })
        }
      },

      cancelSignIn: async () => {
        const api = getApi()
        if (!api) return
        try {
          await api.cancelSignIn()
        } catch (error) {
          set({ actionError: `Could not cancel the sign-in: ${getErrorMessage(error)}` })
        }
      },

      signOut: async () => {
        const api = getApi()
        if (!api || get().isSigningOut) return
        set({ isSigningOut: true, actionError: null })
        try {
          await api.signOut()
          const [auth, status] = await Promise.all([api.getAuthState(), api.getStatus()])
          applyAuthState(auth)
          applyStatus(status)
        } catch (error) {
          set({ actionError: `Could not sign out of Google: ${getErrorMessage(error)}` })
        } finally {
          set({ isSigningOut: false })
        }
      },

      releaseRuntime: async (runtimeId) => {
        const api = getApi()
        if (!api || get().releasingRuntimeIds.includes(runtimeId)) return
        set(state => ({ releasingRuntimeIds: [...state.releasingRuntimeIds, runtimeId], actionError: null }))
        try {
          await api.releaseRuntime(runtimeId)
          const revision = statusRevision
          const status = await api.getStatus()
          if (statusRevision === revision) applyStatus(status)
        } catch (error) {
          set({ actionError: `Could not release the Google GPU: ${getErrorMessage(error)}` })
        } finally {
          set(state => ({ releasingRuntimeIds: state.releasingRuntimeIds.filter(id => id !== runtimeId) }))
        }
      },

      loadGpuOptions: async () => {
        const api = getApi()
        if (!api) return
        gpuRevision += 1
        const revision = gpuRevision
        set({ isLoadingGpuOptions: true, gpuOptionsError: null })
        try {
          const gpuOptions = await api.listGpuOptions()
          if (gpuRevision === revision) set({ gpuOptions })
        } catch (error) {
          if (gpuRevision === revision) set({ gpuOptions: [], gpuOptionsError: getErrorMessage(error) })
        } finally {
          if (gpuRevision === revision) set({ isLoadingGpuOptions: false })
        }
      },

      saveSettings: async (settings) => {
        const api = getApi()
        if (!api) return
        settings = { ...settings, trainingLocation: get().settings.trainingLocation }
        settingsRevision += 1
        const revision = settingsRevision
        const previous = get().settings
        // Controls answer at once; a failed save puts the stored values back.
        set({ settings, isSavingSettings: true, settingsError: null })
        try {
          const saved = await api.saveSettings(settings)
          if (settingsRevision === revision) set({ settings: saved })
        } catch (error) {
          if (settingsRevision === revision) {
            set({ settings: previous, settingsError: `Could not save the Google Colab settings: ${getErrorMessage(error)}` })
          }
        } finally {
          if (settingsRevision === revision) set({ isSavingSettings: false })
        }
      },

      clearActionError: () => set({ actionError: null })
    }
  })
}

export const useColabStore = createColabStore(getColabApi)
