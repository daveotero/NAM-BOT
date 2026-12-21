// Which Colab GPUs an account can use, what they cost, and which one a job should ask for.
import type { ColabGpuOption, ColabTier } from '../types/colab'
import { colabGpuOrder } from '../../shared/colab-gpu'
import type { ColabRuntimeSpec, ColabRuntimeSpecKey } from './colab-api'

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

/** Null is the signed-out placeholder. An empty response means Google offered no GPUs. */
export function buildGpuOptions(specs: ColabRuntimeSpec[] | null, tier: ColabTier): ColabGpuOption[] {
  if (specs === null) {
    return [{ id: AUTO_GPU_ID, label: 'Automatic (recommended)', computeUnitsPerHour: null, eligible: true }]
  }
  const gpus = specs.filter((spec) => spec.key.variant === 'VARIANT_GPU').sort((a, b) => rank(a.key) - rank(b.key))
  const [recommended] = resolveGpuCandidates(specs, AUTO_GPU_ID)
  const auto: ColabGpuOption = {
    id: AUTO_GPU_ID,
    label: recommended ? 'Automatic (recommended)' : 'Automatic (unavailable)',
    computeUnitsPerHour: recommended ? unitsPerHour(recommended, tier) : null,
    eligible: Boolean(recommended)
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

export function resolveGpuCandidates(specs: ColabRuntimeSpec[], preferredGpu: string): ColabRuntimeSpecKey[] {
  const eligible = new Map(specs.filter(spec => spec.eligible && spec.key.variant === 'VARIANT_GPU')
    .map(spec => [gpuOptionId(spec.key), spec.key]))
  return colabGpuOrder([...eligible.keys()], preferredGpu).flatMap(id => eligible.get(id) ?? [])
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
