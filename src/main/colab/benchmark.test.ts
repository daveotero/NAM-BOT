import { describe, expect, it } from 'vitest'
import { readPackedBest, summarizeEpochTimes, summarizeGpuSamples, summarizeProgressRates } from './benchmark'
import { pickGpuSpec, ColabRuntimeSpec } from './colab-api'

function gpu(accelerator: string, shape: ColabRuntimeSpec['key']['shape'], eligible = true): ColabRuntimeSpec {
  return { key: { variant: 'VARIANT_GPU', accelerator, shape }, eligible }
}

describe('Colab benchmark summaries', () => {
  it('times epochs from ESR-line timestamps, excluding the first epoch from the median', () => {
    const text = [
      { line: 0, t: 100 }, { line: 1, t: 130 }, { line: 2, t: 137 }, { line: 3, t: 145 }, { line: 4, t: 152 }
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n{"line":'
    const summary = summarizeEpochTimes(text)
    expect(summary.epochs).toBe(4)
    expect(summary.firstEpochSeconds).toBe(30)
    expect(summary.medianSecondsExcludingFirst).toBe(7)
    expect(summary.trainingSpanSeconds).toBe(52)
    expect(summary.firstEpochAt).toBe(130)
    expect(summary.lastEpochAt).toBe(152)
  })

  it('summarizes GPU samples inside the training window', () => {
    const csv = [
      '90.00, 0, 0, 300, 23034, 30.1, NVIDIA L4',
      '131.00, 40, 10, 2100, 23034, 60.0, NVIDIA L4',
      '134.00, 60, 20, 2300, 23034, 70.0, NVIDIA L4',
      '200.00, 5, 1, 2300, 23034, 35.0, NVIDIA L4'
    ].join('\n')
    const summary = summarizeGpuSamples(csv, 130, 152)
    expect(summary.samples).toBe(2)
    expect(summary.utilizationMean).toBe(50)
    expect(summary.memoryUsedMaxMiB).toBe(2300)
    expect(summary.memoryTotalMiB).toBe(23034)
    expect(summary.gpuName).toBe('NVIDIA L4')
  })

  it('reads the final training-step rate of each epoch from the Rich progress log', () => {
    const bar = (epoch: number, done: number, rate: string): string =>
      `\r\u001b[2KEpoch ${epoch}/199 \u001b[38;5;56m━━━━\u001b[0m ${done}/66 \u001b[2m0:00:03 • 0:00:00\u001b[0m \u001b[2;4m${rate}it/s\u001b[0m`
    const log = [bar(0, 66, '5.00'), bar(1, 30, '9.00'), bar(1, 66, '20.00'), bar(2, 66, '22.00'), bar(3, 66, '19.00'), bar(3, 10, '1.00')].join('')
    const summary = summarizeProgressRates(log)
    expect(summary.epochsSeen).toBe(4)
    expect(summary.stepsPerEpoch).toBe(66)
    expect(summary.medianStepsPerSecond).toBe(20)
    expect(summary.trainSecondsPerEpoch).toBe(3.3)
  })

  it('reads both packed submodels with one-based epochs', () => {
    const best = readPackedBest(JSON.stringify({
      submodels: [
        { submodel_index: 0, submodel_name: 'channels_3', best_metric: 0.03, epoch: 197 },
        { submodel_index: 1, submodel_name: 'channels_8', best_metric: 0.011, epoch: 199 }
      ]
    }))
    expect(best).toEqual([
      { submodelIndex: 0, submodelName: 'channels_3', bestEsr: 0.03, epoch: 198 },
      { submodelIndex: 1, submodelName: 'channels_8', bestEsr: 0.011, epoch: 200 }
    ])
  })

  it('picks a named accelerator on standard RAM, or the cheapest GPU without a name', () => {
    const specs = [gpu('A100', 'SHAPE_HIGHMEM'), gpu('A100', 'SHAPE_STANDARD'), gpu('T4', 'SHAPE_STANDARD'), gpu('H100', 'SHAPE_STANDARD', false)]
    expect(pickGpuSpec(specs, 'a100')).toEqual({ variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_STANDARD' })
    expect(pickGpuSpec(specs, null)?.accelerator).toBe('T4')
    expect(pickGpuSpec(specs, 'H100')).toBeNull()
  })
})
