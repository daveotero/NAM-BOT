import type { JSX } from 'react'

import { useColabStore } from '../../state/colab-store'
import type { ColabAvailability } from './colab-presentation'

interface ColabConnectionActionProps {
  id: string
  availability: ColabAvailability
}

/** Connect in place without changing the selected location or leaving an editor. */
export default function ColabConnectionAction({ id, availability }: ColabConnectionActionProps): JSX.Element {
  const authState = useColabStore(state => state.authState)
  const pending = useColabStore(state => state.isSignInPending) || authState.status === 'signing-in'
  const error = useColabStore(state => state.settingsError ?? state.actionError)
  const signIn = useColabStore(state => state.signIn)
  const cancelSignIn = useColabStore(state => state.cancelSignIn)
  const restore = (): void => {
    const state = useColabStore.getState()
    void state.saveSettings({ ...state.settings, enabled: true })
  }

  return (
    <>
      {availability.reason && (
        <div id={id} className="colab-account">
          <span className="ui-text-secondary">{pending ? 'Finish signing in in your browser.' : availability.reason}</span>
          {pending ? <button type="button" className="btn btn-sm btn-secondary" onClick={() => void cancelSignIn()}>Cancel</button>
            : availability.fix === 'sign-in' ? <button type="button" className="btn btn-sm btn-secondary" onClick={() => void signIn()}>Sign in with Google</button>
            : availability.fix === 'enable' && <button type="button" className="btn btn-sm btn-secondary" onClick={restore}>Restore Colab training</button>}
        </div>
      )}
      {authState.status === 'error' && <p className="operation-error" role="alert">{authState.message}</p>}
      {error && <p className="operation-error" role="alert">{error}</p>}
    </>
  )
}
