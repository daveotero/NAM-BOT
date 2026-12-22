import { memo, type JSX } from 'react'
import { useAppStore } from '../state/store'
import { useColabStore } from '../state/colab-store'
import { runtimeLocation } from '../features/colab/job-colab-view'
import { getProgressPercent, isActiveRuntime } from '../features/jobs/job-helpers'
import { getTitleBarActivity } from './title-bar-state'
import { formatCheckedAt } from './DiagnosticSummaryCard'
import StatusTrainingLocation from './StatusTrainingLocation'

interface AppStatusBarProps {
  onNavigate: (path: string) => void
}

function AppStatusBar({ onNavigate }: AppStatusBarProps): JSX.Element {
  const validation = useAppStore(state => state.validation)
  const checking = useAppStore(state => state.isBackendValidationLoading)
  const accelerator = useAppStore(state => state.acceleratorDiagnostics)
  const queue = useAppStore(state => state.queue)
  const control = useAppStore(state => state.queueControl)
  const session = useColabStore(state => state.status)
  // Each active run reports its own device, independent of the queue default.
  const activeRuns = queue.filter(job => isActiveRuntime(job.status)).map(job => {
    const percent = getProgressPercent(job)
    return { id: job.jobId, name: job.jobName, target: runtimeLocation(job, session, true), progress: percent === null ? '' : `${Math.round(percent)}%` }
  })
  const activeSummary = activeRuns.map(run => `${run.target}: ${run.name} ${run.progress}`.trim()).join(' · ')
  const queued = queue.filter(job => job.status === 'queued').length
  const activity = getTitleBarActivity(queue, control)
  const backendLabel = checking ? 'Checking local backend' : validation ? validation.overallOk ? 'Local backend ready' : 'Local backend needs attention' : 'Local backend not checked'
  // At launch these are the last saved results, so the tooltip says how old they are.
  const backendTitle = !checking && validation ? `${backendLabel} (checked ${formatCheckedAt(validation.checkedAt)})` : backendLabel
  const acceleratorTitle = accelerator?.checkedAt ? `checked ${formatCheckedAt(accelerator.checkedAt)}` : undefined
  const acceleratorLabel = accelerator?.status === 'ready' ? 'GPU ready'
    : accelerator?.status === 'cpu_only' ? 'CPU mode'
    : !accelerator || accelerator.status === 'not_checked' ? 'Accelerator not checked' : 'Check accelerator'

  return (
    <footer className="app-status-bar" aria-label="Application status">
      <StatusTrainingLocation />
      <button className="status-backend" onClick={() => onNavigate('/diagnostics')} title={backendTitle}>
        <span className="status-led" data-tone={checking || !validation ? 'muted' : validation.overallOk ? 'ready' : 'warning'} aria-hidden="true" />
        {backendLabel}
      </button>
      <button className="status-accelerator" onClick={() => onNavigate('/diagnostics')} title={acceleratorTitle}>Local {acceleratorLabel}</button>
      <button className="status-current-job" onClick={() => onNavigate('/jobs')} title={activeRuns.length > 0 ? `${activity}: ${activeSummary}` : activity}>
        <span className="status-activity" role="status" aria-live="polite" aria-atomic="true">{activity}</span>
        {activeRuns.map(run => (
          <span className="status-run" key={run.id}>
            <span className="status-location">{run.target}</span>
            <span className="status-job-name">{run.name}</span>
            {run.progress && <span>{run.progress}</span>}
          </span>
        ))}
      </button>
      <button className="status-queue" onClick={() => onNavigate('/jobs')}>Queue: {queued}</button>
    </footer>
  )
}

export default memo(AppStatusBar)
