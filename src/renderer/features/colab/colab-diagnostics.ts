import { TRAINING_LOCATION } from '../../../shared/training'
import type { DiagnosticStatus } from '../../components/DiagnosticSummaryCard'
import type { AcceleratorDiagnosticsSummary } from '../../state/store'
import type { ColabAuthState, ColabSessionStatus, ColabSettings } from '../../state/colab-api'
import { getColabStatusMessage, getColabTierLabel, getTierStatement } from './colab-presentation'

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
  if (status.phase !== 'idle') {
    rows.push({
      status: status.phase === 'training' || status.phase === 'keeping-warm' ? 'pass' : status.phase === 'error' ? 'fail' : 'warn',
      title: 'Session',
      message: getColabStatusMessage(status),
      detail: status.runtime ? `GPU: ${status.runtime.gpu}` : undefined
    })
  }
  return rows
}
