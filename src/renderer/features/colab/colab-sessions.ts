import type { ColabGpuOption, ColabSessionStatus } from '../../state/colab-api'

/** Older bridges supply a single session. A summary must never stand in for a sibling. */
export function colabSessions(status: ColabSessionStatus): ColabSessionStatus[] {
  return status.sessions?.length ? status.sessions : [status]
}

export function assignedGpus(status: ColabSessionStatus): string[] {
  return colabSessions(status).flatMap(session => session.runtime ? [session.runtime.gpu] : [])
}

/** Identical GPU models still count as two billable runtimes. */
export function combinedRate(options: ColabGpuOption[], gpus: string[]): string {
  const rates = gpus.map(gpu => options.find(option => option.id !== 'auto' && option.label === gpu)?.computeUnitsPerHour)
  const total = rates.every((rate): rate is number => typeof rate === 'number' && Number.isFinite(rate) && rate >= 0)
    ? `~${rates.reduce((sum, rate) => sum + rate, 0).toLocaleString('en-US', { maximumFractionDigits: 2 })} compute units/hour total`
    : 'combined rate unknown'
  return `In use: ${gpus.join(' + ')}: ${total}`
}
