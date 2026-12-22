import { TRAINING_LOCATION } from '../../../shared/training'
import type { DiagnosticStatus } from '../../components/DiagnosticSummaryCard'
import type { AcceleratorDiagnosticsSummary } from '../../state/store'
import type { ColabAuthState, ColabSessionStatus, ColabSettings } from '../../state/colab-api'
import { getColabStatusMessage, getColabTierLabel, getTierStatement } from './colab-presentation'
import { colabSessions } from './colab-sessions'

export interface ColabDiagnosticRow {
  status: DiagnosticStatus
  title: string
  message: string
  detail?: string
  suggestion?: string
}

interface ColabDiagnosticInput {
  available: boolean
  authState: ColabAuthState
  settings: ColabSettings
  status: ColabSessionStatus
}

/** True when the diagnostics say this computer cannot train on a GPU of its own. */
export function hasNoUsableLocalGpu(diagnostics: AcceleratorDiagnosticsSummary | null): boolean {
  return diagnostics?.status === 'cpu_only' || diagnostics?.status === 'not_visible' || diagnostics?.status === 'error'
}

/** The Google Colab group of the Diagnostics check matrix. */
export function getColabDiagnosticRows({ available, authState, settings, status }: ColabDiagnosticInput): ColabDiagnosticRow[] {
  if (!available) {
    return [{ status: 'skip', title: 'Google Colab', message: 'This build of NAM-BOT cannot connect to Google Colab.' }]
  }
  if (authState.status === 'signed-out') {
    const cleanup = colabSessions(status).find(session => session.cleanupPending)
    if (cleanup) return [{ status: 'warn', title: 'GPU release', message: cleanup.message }]
    return [{ status: 'skip', title: 'Sign-in', message: 'Not signed in. Colab is optional.', suggestion: 'Sign in with Google in Settings to train on a Google GPU.' }]
  }
  if (authState.status === 'signing-in') {
    return [{ status: 'skip', title: 'Sign-in', message: 'Waiting for the Google sign-in in your browser.' }]
  }
  if (authState.status === 'error') {
    return [{ status: 'fail', title: 'Sign-in', message: authState.message, suggestion: authState.needsReauth ? 'Sign in again in Settings.' : undefined }]
  }

  const { account } = authState
  const rows: ColabDiagnosticRow[] = [
    { status: 'pass', title: 'Sign-in', message: account.email ?? 'Signed in to Google' },
    account.tier === 'unknown'
      ? { status: 'warn', title: 'Plan', message: 'Google did not report your Colab plan.' }
      : { status: 'pass', title: 'Plan', message: getColabTierLabel(account.tier), detail: getTierStatement(account.tier) },
    settings.enabled
      ? { status: 'pass', title: 'Colab training', message: `Connected. Training location: ${TRAINING_LOCATION[settings.trainingLocation]}.` }
      : { status: 'skip', title: 'Colab training', message: 'Training was turned off. Restore it in Settings to use Colab.' }
  ]
  const active = colabSessions(status).filter(session => session.phase !== 'idle')
  for (const [index, session] of active.entries()) {
    rows.push({
      status: session.phase === 'training' || session.phase === 'keeping-warm' ? 'pass' : session.phase === 'error' ? 'fail' : 'warn',
      title: active.length > 1 ? `Session ${index + 1}` : 'Session',
      message: getColabStatusMessage(session),
      detail: session.runtime ? `GPU: ${session.runtime.gpu}` : undefined
    })
  }
  return rows
}
