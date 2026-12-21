import type { JSX } from 'react'

import { useColabStore } from '../../state/colab-store'
import type { ColabAuthState } from '../../state/colab-api'
import { BOTH_TRAINING_HINT, getColabTierLabel, getTierStatement } from './colab-presentation'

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
    <div className="guide-content">
      <p>
        Google Colab lends out GPUs, including free ones when it has them. NAM-BOT signs in to your Google account, gets a GPU, uploads your audio, trains,
        downloads the model and gives the GPU back. You never need to open Colab yourself.
      </p>
      <p><strong>{getGuideStatus(available, authState)}</strong></p>

      <h3 className="guide-step-title">1. Sign in with Google</h3>
      <p>Open <strong>Settings &gt; Google Colab</strong>, choose <strong>Sign in with Google</strong>, approve in your browser, then return to NAM-BOT.</p>

      <h3 className="guide-step-title">2. Choose where the queue trains</h3>
      <p>Choose <strong>Training location</strong> in Settings or the bottom bar. The change applies to waiting and new jobs. Running jobs finish where they started.</p>
      <p><strong>Both:</strong> {BOTH_TRAINING_HINT}</p>

      <h3 className="guide-step-title">3. Create a job</h3>
      <p>In <strong>Jobs</strong>, choose <strong>New Job</strong>. Save and queue it as usual. Colab runs upload audio to Google and may use paid compute units.</p>

      <h3 className="guide-step-title">4. Let NAM-BOT wait for you</h3>
      <p>
        If Google has no free GPU, the job card says why and counts down to the next try. NAM-BOT reconnects by itself if the connection drops.
        Keep NAM-BOT open and the computer awake until the job finishes.
      </p>

      <h3 className="guide-step-title">5. Collect the model</h3>
      <p>The finished job card has the same model and folder links as a local run.</p>

      <h3 className="guide-step-title">What your plan gives</h3>
      <p>{getTierStatement('free')}</p>
      <p>Paid Colab plans: {getTierStatement('pro')}</p>
    </div>
  )
}
