import type { JSX, ReactNode } from 'react'

export type DiagnosticStatus = 'pass' | 'warn' | 'fail' | 'skip'

export interface DiagnosticSummary {
  title: string
  status: DiagnosticStatus
  label: string
  detail: string
  checkedAt: string | null
}

export function getDiagnosticStatusColor(status: DiagnosticStatus): string {
  switch (status) {
    case 'pass': return 'var(--neon-green)'
    case 'warn': return 'var(--neon-cyan)'
    case 'fail': return 'var(--neon-magenta)'
    case 'skip': return 'var(--text-steel)'
  }
}

export function getDiagnosticStatusLabel(status: DiagnosticStatus): string {
  switch (status) {
    case 'pass': return 'PASS'
    case 'warn': return 'CHECK'
    case 'fail': return 'FAIL'
    case 'skip': return 'SKIP'
  }
}

/** Saved results can be days old, so anything not from today shows its date. */
export function formatCheckedAt(checkedAt: string, now: Date = new Date()): string {
  const checked = new Date(checkedAt)
  if (Number.isNaN(checked.getTime())) return checkedAt
  return checked.toDateString() === now.toDateString()
    ? checked.toLocaleTimeString()
    : checked.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** The dashboard and Diagnostics use the same reading hierarchy and status language. */
export default function DiagnosticSummaryCard({ summary, children }: { summary: DiagnosticSummary; children?: ReactNode }): JSX.Element {
  return (
    <div className="diagnostic-summary-card">
      <div className="diagnostic-summary-heading">
        <span>{summary.title}</span>
        <span className="diagnostic-summary-status" style={{ color: getDiagnosticStatusColor(summary.status) }}>
          <span className="status-led" aria-hidden="true" />{getDiagnosticStatusLabel(summary.status)}
        </span>
      </div>
      <strong className="diagnostic-summary-label">{summary.label}</strong>
      <p className="diagnostic-summary-detail">{summary.detail} {children}</p>
      {summary.checkedAt && (
        <small className="diagnostic-summary-time">Checked {formatCheckedAt(summary.checkedAt)}</small>
      )}
    </div>
  )
}
