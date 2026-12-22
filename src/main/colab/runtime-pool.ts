import {
  effectiveColabLimit, normalizeColabSettings, type ColabAuthState, type ColabGpuOption,
  type ColabJobHandlers, type ColabJobRequest, type ColabJobResult, type ColabSessionStatus,
  type ColabSettings, type ColabTrainingService
} from '../types/colab'
import { accountFingerprint } from './account-identity'
import { CanceledError } from './engine-types'
import { ColabSessionEngine, type EngineDeps } from './session-engine'
import { DEFAULT_ENGINE_TIMINGS, nextCreateAllowedAt } from './session-policy'
import { parsePool, type PersistedState } from './session-state'

interface Slot {
  engine: ColabSessionEngine
  state: PersistedState
  jobId?: string
  releasing?: boolean
}

/**
 * The two engines own disjoint runtime names, kernels, transfers and timers.
 * Authentication, creation policy and the atomic state file belong to the account.
 * The first slot's policy is authoritative, including when reading a v1 file.
 */
export class ColabRuntimePool implements ColabTrainingService {
  private readonly slots: Slot[]
  private readonly policy: PersistedState
  private readonly listeners = new Set<(status: ColabSessionStatus) => void>()
  private readonly stopAuth: () => void
  private settings: ColabSettings
  private allocating = false
  private readonly waiting = new Set<() => void>()
  private retryTimer: unknown = null
  private switching = false
  private disposed = false

  constructor(private readonly deps: EngineDeps) {
    this.settings = normalizeColabSettings(deps.settings)
    const slots = parsePool(deps.stateStore.load())
    this.policy = slots[0]
    this.slots = slots.map((state, index): Slot => {
      const engine = new ColabSessionEngine({
        ...deps,
        pool: {
          state, policy: this.policy,
          save: () => {
            // A single-runtime profile remains readable by older releases.
            const document = slots[1].knownRuntimes.length ? { version: 2, slots } : slots[0]
            deps.stateStore.save(JSON.stringify(document))
          },
          acquire: signal => this.acquire(index, signal),
          allocationBlocked: () => this.allocationBlocked(index),
          switchingAccount: () => this.switching,
          hasOtherRuntime: () => Boolean(this.slots[1 - index].state.runtime),
          deferAllocation: () => this.deferAllocation(index),
          // A sibling in handoff grace leaves the extended wait to the last GPU to finish.
          spare: () => this.slots[1 - index].engine.hasWarmPriority()
        }
      })
      engine.onStatus(() => this.publish())
      return { state, engine }
    })
    this.stopAuth = deps.auth.onState(() => this.publish())
  }

  /** Re-evaluated after eligibility, at submission and on receipt of a delayed allocation. */
  private allocationBlocked(index: number): boolean {
    const other = this.slots[1 - index]
    return this.switching || this.slots.some(slot => !slot.engine.ownsAccount() || slot.engine.hasUnconfirmedRelease()) ||
      !!other.state.pendingCreate || !!other.releasing || (!!other.state.runtime &&
        effectiveColabLimit(this.settings, this.getAuthState()) === 1)
  }

  private async acquire(index: number, signal: AbortSignal): Promise<() => void> {
    // A recovery may arrive while another POST is being reconciled, or
    // after the user lowered the maximum. It keeps its own checkpoint.
    while ((this.allocating || this.allocationBlocked(index)) && !signal.aborted) {
      await new Promise<void>(resolve => {
        const wake = (): void => {
          this.waiting.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        this.waiting.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
    if (signal.aborted) throw new CanceledError()
    this.allocating = true
    return () => {
      this.allocating = false
      for (const wake of this.waiting) wake()
    }
  }

  private retryAt(): number {
    const now = this.deps.clock.now()
    return Math.max(this.policy.refusal?.retryAt ?? 0, nextCreateAllowedAt(this.policy.createTimes, now,
      { ...DEFAULT_ENGINE_TIMINGS, ...this.deps.timings }))
  }

  private extraAllowed(): boolean {
    return effectiveColabLimit(this.settings, this.getAuthState()) === 2 &&
      !this.policy.blockedAt && this.retryAt() <= this.deps.clock.now()
  }

  private deferAllocation(index: number): boolean {
    const other = this.slots[1 - index]
    if (!other.engine.ownsAccount()) return false
    // The first GPU may have finished while eligibility / a refusal was in
    // flight. Return this job to queue order so that GPU can take it.
    return !!other.state.pendingCreate || (!!other.state.runtime && (!other.jobId || !this.extraAllowed()))
  }

  private available(jobId: string): Slot | undefined {
    if (this.disposed || this.switching || this.getAuthState().status !== 'signed-in' ||
      this.slots.some(slot => slot.jobId === jobId)) return
    const owned = this.slots.filter(slot => slot.engine.ownsAccount())
    const saved = owned.find(slot => slot.state.job?.jobId === jobId)
    if (saved) return !saved.jobId && !saved.releasing ? saved : undefined
    if (owned.length !== this.slots.length) return
    if (owned.some(slot => slot.state.job && !slot.jobId)) return
    const busy = owned.filter(slot => slot.jobId)
    const free = owned.filter(slot => !slot.jobId && !slot.releasing && slot.engine.getStatus().phase !== 'releasing')
    if (busy.length && (!busy.every(slot => slot.state.runtime) ||
      effectiveColabLimit(this.settings, this.getAuthState()) !== 2)) return
    // Reuse the retained GPU first so the spare still expires on its original deadline.
    const ready = free.filter(slot => slot.state.runtime && !slot.engine.hasUnconfirmedRelease())
    if (ready.length) return ready.find(slot => slot.engine.hasWarmPriority()) ?? ready[0]
    if (owned.some(slot => slot.state.pendingCreate || slot.engine.hasUnconfirmedRelease() || slot.releasing)) return
    if (owned.some(slot => slot.state.runtime && !slot.jobId)) return
    if (busy.length && !this.extraAllowed()) return
    return free[0]
  }

  canRunJob(jobId: string): boolean {
    return !!this.available(jobId)
  }

  async runJob(request: ColabJobRequest, handlers: ColabJobHandlers): Promise<ColabJobResult> {
    const slot = this.available(request.jobId)
    if (!slot) throw new Error('No Colab runtime is available for this job.')
    slot.jobId = request.jobId
    try {
      return await slot.engine.runJob(request, handlers)
    } finally {
      delete slot.jobId
      this.publish()
    }
  }

  async cancelJob(jobId: string): Promise<void> {
    const slot = this.slots.find(entry => entry.engine.ownsAccount() &&
      (entry.jobId === jobId || entry.state.job?.jobId === jobId))
    await slot?.engine.cancelJob(jobId)
  }

  async getResumableJobs(): Promise<string[]> {
    if (this.switching) return []
    return (await Promise.all(this.slots.filter(slot => slot.engine.ownsAccount())
      .map(slot => slot.engine.getResumableJobs()))).flat()
  }

  async releaseRuntime(runtimeId?: string): Promise<void> {
    const targets = this.slots.filter(slot => slot.engine.ownsAccount() &&
      (runtimeId === undefined || slot.state.runtime?.name === runtimeId))
    if (runtimeId !== undefined && targets.some(slot => slot.jobId || slot.state.job)) {
      throw new Error('Stop this Colab job before releasing its GPU.')
    }
    await Promise.all(targets.map(async (slot): Promise<void> => {
      slot.releasing = true
      try {
        await slot.engine.releaseRuntime()
      } finally {
        slot.releasing = false
        this.publish()
      }
    }))
  }

  getAuthState(): ColabAuthState { return this.deps.auth.getState() }
  onAuthState(listener: (state: ColabAuthState) => void): () => void { return this.deps.auth.onState(listener) }
  cancelSignIn(): void { this.deps.auth.cancelSignIn() }
  listGpuOptions(): Promise<ColabGpuOption[]> { return this.slots[0].engine.listGpuOptions() }

  async signIn(): Promise<ColabAuthState> {
    const current = this.getAuthState()
    const active = this.slots.some(slot => slot.jobId || (slot.engine.ownsAccount() && slot.state.job && slot.engine.getStatus().runtime))
    // A live sibling can keep running through reauthentication, but it
    // must never start using credentials from a different Google account.
    const requiredEmail = current.status === 'error' && current.needsReauth && this.slots.some(slot => slot.state.job)
      ? this.deps.auth.getAccountEmail() : null
    if (this.switching || (active && !requiredEmail)) {
      throw new Error('Finish or stop active Colab jobs before switching accounts.')
    }
    this.switching = true
    try {
      await this.releaseIdle()
      const generation = this.deps.auth.getGeneration()
      const auth = await this.slots[0].engine.signIn(requiredEmail ?? undefined)
      if (auth.status === 'signed-in' && generation !== this.deps.auth.getGeneration()) this.slots[1].engine.afterSignIn()
      return auth
    } finally {
      this.switching = false
      this.publish()
    }
  }

  private async releaseIdle(): Promise<void> {
    await Promise.all(this.slots.filter(slot => slot.engine.ownsAccount() && slot.state.runtime && !slot.state.job)
      .map(slot => slot.engine.releaseRuntime()))
  }

  async signOut(): Promise<void> {
    if (this.switching) throw new Error('A Google account change is already in progress.')
    const owned = this.slots.filter(slot => slot.engine.ownsAccount())
    for (const slot of owned) slot.engine.assertCanSignOut()
    this.switching = true
    try {
      const account = accountFingerprint(this.deps.auth.getAccountEmail()) ?? this.policy.cooldownAccount
      await this.releaseRuntime()
      await this.deps.auth.signOut()
      for (const slot of owned) slot.engine.afterSignOut(account)
    } finally {
      this.switching = false
      this.publish()
    }
  }

  updateSettings(settings: ColabSettings): void {
    this.settings = normalizeColabSettings(settings)
    for (const slot of this.slots) slot.engine.updateSettings(this.settings)
    this.publish()
  }

  getStatus(): ColabSessionStatus {
    const sessions = this.slots.map((slot): ColabSessionStatus => {
      if (slot.engine.ownsAccount()) return slot.engine.getStatus()
      return {
        phase: 'error', runtime: null, jobId: null, cleanupPending: true,
        pendingAllocationJobId: slot.state.pendingCreate?.jobId,
        message: 'A previous Google account may still be using a GPU. Sign back in to that account and check Runtime → Manage sessions in Colab.',
        attempt: 0, reconnectCount: 0, nextRetryAt: null, warmUntil: null, guidance: null,
        updatedAt: slot.engine.getStatus().updatedAt
      }
    })
    const main = sessions.find(status => status.jobId) ?? sessions.find(status => status.runtime) ??
      sessions.find(status => status.phase !== 'idle') ?? sessions[0]
    const retry = this.retryAt()
    const pending = sessions.find(status => status.pendingAllocationJobId)
    return {
      ...main, sessions,
      ...(sessions.some(status => status.cleanupPending) ? { cleanupPending: true } : {}),
      ...(pending ? { pendingAllocationJobId: pending.pendingAllocationJobId } : {}),
      parallelReady: this.slots.some(slot => slot.jobId) && this.canRunJob(''),
      dispatchReady: this.canRunJob(''),
      ...(retry > this.deps.clock.now() && effectiveColabLimit(this.settings, this.getAuthState()) === 2
        ? { parallelRetryAt: new Date(retry).toISOString() } : {})
    }
  }

  private publish(): void {
    if (this.disposed) return
    for (const wake of this.waiting) wake()
    const status = this.getStatus()
    if (this.retryTimer !== null) this.deps.clock.clearTimeout(this.retryTimer)
    this.retryTimer = status.parallelRetryAt ? this.deps.clock.setTimeout(() => {
      this.retryTimer = null
      this.publish()
    }, Date.parse(status.parallelRetryAt) - this.deps.clock.now()) : null
    for (const listener of this.listeners) {
      try { listener(status) } catch (error) { this.deps.logger.warn('Colab status listener failed:', error) }
    }
  }

  onStatus(listener: (status: ColabSessionStatus) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.retryTimer !== null) this.deps.clock.clearTimeout(this.retryTimer)
    this.stopAuth()
    this.listeners.clear()
    await Promise.all(this.slots.map(slot => slot.engine.dispose()))
  }
}
