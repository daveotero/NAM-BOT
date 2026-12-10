// Pure summaries for the Colab GPU benchmark: epoch timing, GPU samples, final ESR.

export interface EpochTimingSummary {
  epochs: number
  firstEpochSeconds: number | null
  medianSecondsExcludingFirst: number | null
  meanSecondsExcludingFirst: number | null
  trainingSpanSeconds: number | null
  firstEpochAt: number | null
  lastEpochAt: number | null
}

export interface GpuSampleSummary {
  samples: number
  gpuName: string | null
  utilizationMean: number | null
  utilizationMedian: number | null
  utilizationP90: number | null
  memoryControllerMean: number | null
  memoryUsedMaxMiB: number | null
  memoryTotalMiB: number | null
  powerMeanWatts: number | null
}

export interface PackedBestEntry {
  submodelIndex: number
  submodelName: string | null
  bestEsr: number | null
  epoch: number | null
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
}

function round(value: number | null, digits = 2): number | null {
  if (value === null) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

// epoch-times.jsonl: {"line": 0, "t": start} then {"line": n, "t": time the n-th ESR record appeared}.
export function summarizeEpochTimes(text: string): EpochTimingSummary {
  const marks = new Map<number, number>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value: unknown = JSON.parse(line)
      if (typeof value === 'object' && value !== null && 'line' in value && 't' in value
        && typeof value.line === 'number' && typeof value.t === 'number' && !marks.has(value.line)) {
        marks.set(value.line, value.t)
      }
    } catch {
      // Skip a partially written line.
    }
  }
  const epochNumbers = [...marks.keys()].filter((key) => key > 0).sort((a, b) => a - b)
  const durations: number[] = []
  for (const epoch of epochNumbers) {
    const end = marks.get(epoch)
    const start = marks.get(epoch - 1)
    if (end !== undefined && start !== undefined) durations.push(end - start)
  }
  const firstEpochSeconds = marks.has(1) && marks.has(0) ? (marks.get(1) ?? 0) - (marks.get(0) ?? 0) : null
  const rest = epochNumbers.filter((epoch) => epoch >= 2 && marks.has(epoch - 1))
    .map((epoch) => (marks.get(epoch) ?? 0) - (marks.get(epoch - 1) ?? 0))
  const firstAt = marks.get(1) ?? null
  const lastAt = epochNumbers.length > 0 ? marks.get(epochNumbers[epochNumbers.length - 1]) ?? null : null
  return {
    epochs: epochNumbers.length,
    firstEpochSeconds: round(firstEpochSeconds),
    medianSecondsExcludingFirst: round(median(rest)),
    meanSecondsExcludingFirst: round(mean(rest)),
    trainingSpanSeconds: marks.has(0) && lastAt !== null ? round(lastAt - (marks.get(0) ?? 0), 1) : null,
    firstEpochAt: firstAt,
    lastEpochAt: lastAt
  }
}

// gpu-samples.csv rows: unix time, util %, memory-controller util %, used MiB, total MiB, power W, name.
export function summarizeGpuSamples(text: string, from: number | null, to: number | null): GpuSampleSummary {
  const rows = text.split(/\r?\n/).map((line) => line.split(',').map((cell) => cell.trim())).filter((cells) => cells.length >= 7)
  const inWindow = rows.filter((cells) => {
    const time = Number(cells[0])
    return Number.isFinite(time) && (from === null || time >= from) && (to === null || time <= to)
  })
  const column = (index: number): number[] => inWindow.map((cells) => Number(cells[index])).filter((value) => Number.isFinite(value))
  const utilization = column(1)
  const memoryUsed = column(3)
  return {
    samples: inWindow.length,
    gpuName: inWindow[0]?.slice(6).join(',') ?? rows[0]?.slice(6).join(',') ?? null,
    utilizationMean: round(mean(utilization), 1),
    utilizationMedian: round(median(utilization), 1),
    utilizationP90: round(percentile(utilization, 0.9), 1),
    memoryControllerMean: round(mean(column(2)), 1),
    memoryUsedMaxMiB: memoryUsed.length > 0 ? Math.max(...memoryUsed) : null,
    memoryTotalMiB: column(4)[0] ?? null,
    powerMeanWatts: round(mean(column(5)), 1)
  }
}

export interface ProgressRateSummary {
  epochsSeen: number
  stepsPerEpoch: number | null
  medianStepsPerSecond: number | null
  trainSecondsPerEpoch: number | null
}

// Lightning's Rich progress bar ("Epoch 12/199 ━━ 66/66 0:00:03 • 0:00:00 19.93it/s") repaints with
// carriage returns; the last repaint of each finished epoch carries its training-step rate.
export function summarizeProgressRates(logText: string): ProgressRateSummary {
  // eslint-disable-next-line no-control-regex
  const plain = logText.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
  const finalRate = new Map<number, { rate: number; total: number }>()
  for (const segment of plain.split(/[\r\n]+/)) {
    const match = /Epoch (\d+)\/\d+\D.*?(\d+)\/(\d+)\s.*?([\d.]+)it\/s/.exec(segment)
    if (!match) continue
    const epoch = Number(match[1])
    const done = Number(match[2])
    const total = Number(match[3])
    const rate = Number(match[4])
    if (done === total && total > 0 && rate > 0) {
      finalRate.set(epoch, { rate, total })
    }
  }
  // Epoch 0 includes warm-up, so it is left out like in the epoch timing.
  const rates = [...finalRate.entries()].filter(([epoch]) => epoch >= 1).map(([, value]) => value)
  const stepsPerEpoch = rates[0]?.total ?? null
  const medianRate = median(rates.map((value) => value.rate))
  return {
    epochsSeen: finalRate.size,
    stepsPerEpoch,
    medianStepsPerSecond: round(medianRate),
    trainSecondsPerEpoch: medianRate && stepsPerEpoch ? round(stepsPerEpoch / medianRate) : null
  }
}

export function readPackedBest(text: string): PackedBestEntry[] {
  const value: unknown = JSON.parse(text)
  const submodels = typeof value === 'object' && value !== null && 'submodels' in value && Array.isArray(value.submodels) ? value.submodels : []
  return submodels.flatMap((entry: unknown): PackedBestEntry[] => {
    if (typeof entry !== 'object' || entry === null) return []
    const index = 'submodel_index' in entry && typeof entry.submodel_index === 'number' ? entry.submodel_index : null
    if (index === null) return []
    return [{
      submodelIndex: index,
      submodelName: 'submodel_name' in entry && typeof entry.submodel_name === 'string' ? entry.submodel_name : null,
      bestEsr: 'best_metric' in entry && typeof entry.best_metric === 'number' ? entry.best_metric : null,
      // packed_best.json stores zero-based epochs.
      epoch: 'epoch' in entry && typeof entry.epoch === 'number' ? entry.epoch + 1 : null
    }]
  })
}
