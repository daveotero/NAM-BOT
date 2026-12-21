/** Only standard L4 and T4 are automatic choices. Never upgrade on capacity. */
export function colabGpuOrder(eligible: string[], preference: string): string[] {
  const find = (id: string): string | undefined => eligible.find(value => value.toUpperCase() === id.toUpperCase())
  const manual = preference === 'auto' ? undefined : find(preference)
  const t4 = find('T4')
  const first = manual ?? find('L4')
  return first && first !== t4 ? (t4 ? [first, t4] : [first]) : t4 ? [t4] : []
}
