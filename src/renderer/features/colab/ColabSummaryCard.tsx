import type { JSX } from 'react'
import { Link } from 'react-router-dom'

import DiagnosticSummaryCard from '../../components/DiagnosticSummaryCard'
import { useColabStore } from '../../state/colab-store'
import { getColabDiagnosticSummary } from './colab-presentation'

export default function ColabSummaryCard(): JSX.Element {
  const available = useColabStore(state => state.available)
  const authState = useColabStore(state => state.authState)
  const settings = useColabStore(state => state.settings)
  const status = useColabStore(state => state.status)
  const summary = getColabDiagnosticSummary({ available, authState, settings, status })
  return (
    <DiagnosticSummaryCard summary={summary}>
      {available && <Link className="colab-link colab-setup" to="/settings?section=colab">
        {authState.status === 'signed-out' ? 'Set up Colab' : 'Colab settings'}
      </Link>}
    </DiagnosticSummaryCard>
  )
}
