import { createHash } from 'crypto'

/** Compare sign-ins without keeping a Google address in queue or session files. */
export function accountFingerprint(email: string | null): string | null {
  return email ? createHash('sha256').update(email.trim().toLowerCase()).digest('hex') : null
}
