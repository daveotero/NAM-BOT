import { memo, type JSX } from 'react'
import { useAppStore } from '../state/store'
import { getProgressPercent, isActiveRuntime } from '../features/jobs/job-helpers'
import { getTitleBarActivity } from './title-bar-state'
import { formatCheckedAt } from './DiagnosticSummaryCard'

interface AppStatusBarProps {
  onNavigate: (path: string) => void
}

function AppStatusBar({ onNavigate }: AppStatusBarProps): JSX.Element {
  const validation = useAppStore(state => state.validation)
  const checking = useAppStore(state => state.isBackendValidationLoading)
  const accelerator = useAppStore(state => state.acceleratorDiagnostics)
  const queue = useAppStore(state => state.queue)
  const control = useAppStore(state => state.queueControl)
  // One local and one Colab run can be active at the same time.
  const activeRuns = queue.filter(job => isActiveRuntime(job.status))
  const activeSummary = activeRuns.map(job => {
    const percent = getProgressPercent(job)
    return percent === null ? job.jobName : `${job.jobName} ${Math.round(percent)}%`
  }).join(' · ')
  const queued = queue.filter(job => job.status === 'queued').length
  const activity = getTitleBarActivity(queue, control)
  const backendLabel = checking ? 'Checking backend' : validation ? validation.overallOk ? 'Backend ready' : 'Backend needs attention' : 'Backend not checked'
  // At launch these are the last saved results, so the tooltip says how old they are.
  const backendTitle = !checking && validation ? `${backendLabel} (checked ${formatCheckedAt(validation.checkedAt)})` : backendLabel
  const acceleratorTitle = accelerator?.checkedAt ? `checked ${formatCheckedAt(accelerator.checkedAt)}` : undefined
  const acceleratorLabel = accelerator?.status === 'ready' ? 'GPU ready'
    : accelerator?.status === 'cpu_only' ? 'CPU mode'
    : !accelerator || accelerator.status === 'not_checked' ? 'Accelerator not checked' : 'Check accelerator'

  return (
    <footer className="app-status-bar" aria-label="Application status">
      <button className="status-backend" onClick={() => onNavigate('/diagnostics')} title={backendTitle}>
        <span className="status-led" data-tone={checking || !validation ? 'muted' : validation.overallOk ? 'ready' : 'warning'} aria-hidden="true" />
        {backendLabel}
      </button>
      <button className="status-accelerator" onClick={() => onNavigate('/diagnostics')} title={acceleratorTitle}>{acceleratorLabel}</button>
      <button className="status-current-job" onClick={() => onNavigate('/jobs')} title={activeRuns.length > 0 ? `${activity}: ${activeSummary}` : activity}>
        <span className="status-activity" role="status" aria-live="polite" aria-atomic="true">{activity}</span>
        {activeRuns.length > 1 && <span>{activeRuns.length} runs</span>}
        {activeRuns.length > 0 && <span className="status-job-name">{activeSummary}</span>}
      </button>
      <button className="status-queue" onClick={() => onNavigate('/jobs')}>Queue: {queued}</button>
    </footer>
  )
}

export default memo(AppStatusBar)
