import type { JSX } from 'react'

import { COLAB_RESOURCES_URL } from '../../../shared/colab-links'
import { useColabStore } from '../../state/colab-store'
import type { ColabAuthState } from '../../state/colab-api'
import { getColabTierLabel, getTierStatement } from './colab-presentation'

function getGuideStatus(available: boolean, authState: ColabAuthState): string {
  if (!available) return 'This build of NAM-BOT cannot connect to Google Colab.'
  switch (authState.status) {
    case 'signed-in': return `Signed in as ${authState.account.email ?? 'your Google account'} (${getColabTierLabel(authState.account.tier)}).`
    case 'signing-in': return 'Waiting for you to finish signing in to Google in your browser.'
    case 'error': return authState.needsReauth ? 'Your Google sign-in expired. Sign in again in Settings.' : authState.message
    case 'signed-out': return 'You are not signed in to Google yet.'
  }
}

/** The Setup Guide's Colab path, written for someone who has never heard of Colab. */
export default function ColabGuideSection(): JSX.Element {
  const available = useColabStore((state) => state.available)
  const authState = useColabStore((state) => state.authState)

  return (
    <div className="guide-content ui-text-body">
      <p>
        Use a Google GPU without setting up Python on this computer. NAM-BOT uploads your audio to Google,
        runs the training and downloads your model. Paid plans may use compute units.
      </p>
      <p className="guide-note"><strong>Google account:</strong> {getGuideStatus(available, authState)}</p>

      <h3 className="guide-step-title">1. Sign in with Google</h3>
      <p>Open <strong>Settings &gt; Google Colab</strong>, choose <strong>Sign in with Google</strong>, approve in your browser, then return to NAM-BOT.</p>

      <h3 className="guide-step-title">2. Choose where the queue trains</h3>
      <p>In Settings or the status bar, open <strong>Training location</strong> and choose <strong>Google Colab</strong>.
        The change applies to waiting and new jobs. Running jobs finish where they started.</p>
      <p>Choose <strong>Both</strong> to run separate jobs in parallel. Each job runs once, on the next available device.</p>

      <h3 className="guide-step-title">3. Create a job</h3>
      <p>In <strong>Jobs</strong>, choose <strong>New Job</strong>. Match the input signal to your recording, select a preset, then choose <strong>Save Job</strong> and <strong>Queue</strong>.</p>

      <h3 className="guide-step-title">4. Monitor training</h3>
      <p>
        If Google has no free GPU, the job card says why and counts down to the next try. NAM-BOT reconnects by itself if the connection drops.
        Keep NAM-BOT open and the computer awake until the job finishes.
      </p>

      <h3 className="guide-step-title">5. Find your model</h3>
      <p>On the finished job card, choose <strong>Open Folder</strong> to find your <code>.nam</code> file.</p>

      <h3 className="guide-step-title">Colab plans</h3>
      <p><strong>Free:</strong> {getTierStatement('free')}</p>
      <p><strong>Paid:</strong> {getTierStatement('pro')}{' '}
        <a className="colab-link" href={COLAB_RESOURCES_URL} target="_blank" rel="noopener noreferrer">Check in Colab</a>
        {' → Runtime → View resources. Use the same Google account as NAM-BOT.'}</p>
    </div>
  )
}
