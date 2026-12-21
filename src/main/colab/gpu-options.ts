// Which Colab GPUs an account can use, what they cost, and which one a job should ask for.
import type { ColabGpuOption, ColabTier } from '../types/colab'
import { ColabRuntimeSpec, ColabRuntimeSpecKey, pickCheapestGpuSpec } from './colab-api'

export const AUTO_GPU_ID = 'auto'

// Compute units per hour measured in the spike (docs/colab-remote-training-spike.md).
// Others are not measured and Google does not expose rates through the API.
const MEASURED_UNITS_PER_HOUR: Record<string, number> = { T4: 1.32, L4: 2.73 }
const GPU_ORDER = ['T4', 'L4', 'G4', 'A100', 'H100']

export function gpuOptionId(key: ColabRuntimeSpecKey): string {
  return key.shape === 'SHAPE_HIGHMEM' ? `${key.accelerator}-highmem` : key.accelerator
}

export function gpuLabel(key: ColabRuntimeSpecKey): string {
  return key.shape === 'SHAPE_HIGHMEM' ? `${key.accelerator} (high memory)` : key.accelerator
}

function rank(key: ColabRuntimeSpecKey): number {
  const index = GPU_ORDER.indexOf(key.accelerator.toUpperCase())
  return (index === -1 ? GPU_ORDER.length : index) * 2 + (key.shape === 'SHAPE_HIGHMEM' ? 1 : 0)
}

function unitsPerHour(key: ColabRuntimeSpecKey, tier: ColabTier): number | null {
  // Free accounts are not charged compute units.
  if (tier === 'free' || key.shape === 'SHAPE_HIGHMEM') {
    return null
  }
  return MEASURED_UNITS_PER_HOUR[key.accelerator.toUpperCase()] ?? null
}

/** 'auto' first (the cheapest eligible GPU), then every GPU Colab lists, cheapest first. */
export function buildGpuOptions(specs: ColabRuntimeSpec[], tier: ColabTier): ColabGpuOption[] {
  const gpus = specs.filter((spec) => spec.key.variant === 'VARIANT_GPU').sort((a, b) => rank(a.key) - rank(b.key))
  const cheapest = pickCheapestGpuSpec(specs)
  const auto: ColabGpuOption = {
    id: AUTO_GPU_ID,
    label: cheapest ? `Automatic (${gpuLabel(cheapest)})` : 'Automatic',
    computeUnitsPerHour: cheapest ? unitsPerHour(cheapest, tier) : null,
    eligible: cheapest !== null || specs.length === 0
  }
  const seen = new Set<string>()
  const options: ColabGpuOption[] = [auto]
  for (const spec of gpus) {
    const id = gpuOptionId(spec.key)
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    options.push({ id, label: gpuLabel(spec.key), computeUnitsPerHour: unitsPerHour(spec.key, tier), eligible: spec.eligible })
  }
  return options
}

/**
 * The GPUs to ask Colab for, in order: the preferred one when the account may use it, then
 * the cheapest eligible GPU (T4) as the fallback when the preferred one has no capacity.
 */
export function resolveGpuCandidates(specs: ColabRuntimeSpec[], preferredGpu: string): ColabRuntimeSpecKey[] {
  const cheapest = pickCheapestGpuSpec(specs)
  const preferred = preferredGpu === AUTO_GPU_ID
    ? null
    : specs.find((spec) => spec.eligible && spec.key.variant === 'VARIANT_GPU' && gpuOptionId(spec.key).toUpperCase() === preferredGpu.toUpperCase())?.key ?? null
  const candidates: ColabRuntimeSpecKey[] = []
  if (preferred) {
    candidates.push(preferred)
  }
  if (cheapest && (!preferred || gpuOptionId(cheapest) !== gpuOptionId(preferred))) {
    candidates.push(cheapest)
  }
  return candidates
}

export function parseTier(raw: string): ColabTier {
  const value = raw.toUpperCase()
  if (value.includes('PRO_PLUS') || value.includes('PROPLUS')) {
    return 'pro_plus'
  }
  if (value.includes('PRO')) {
    return 'pro'
  }
  return value.includes('FREE') ? 'free' : 'unknown'
}

/**
 * The longest one runtime is assumed to live, in milliseconds. Google states "at most 12
 * hours" for free accounts and "up to 24 hours" only for Pro+; it gives no number for Pro,
 * so Pro (and an unknown plan) is planned like free rather than warned too late.
 */
export function maxSessionMs(tier: ColabTier): number {
  return (tier === 'pro_plus' ? 24 : 12) * 60 * 60_000
}
