import { useEffect, type JSX } from 'react'

import { COLAB_FEATURES } from '../../../shared/colab-features'
import { TRAINING_LOCATION } from '../../../shared/training'
import { effectiveColabLimit, eligibleForParallelColab } from '../../../main/types/colab'
import { DraftNumberInput } from '../../components/DraftInput'
import NamBotWordmark from '../../components/NamBotWordmark'
import { useColabStore } from '../../state/colab-store'
import { readWholeNumber } from '../../utils/number-input'
import type { ColabSettings } from '../../state/colab-api'
import {
  BOTH_TRAINING_HINT,
  buildGpuChoices,
  getColabTierLabel,
  getUnitRateHint,
  isPreferredGpuUnavailable,
  pendingLimitNotice,
  needsReauth
} from './colab-presentation'
import { canSelectLocation, selectTrainingLocation } from './training-location'
import ColabComputeHelp from './ColabComputeHelp'
import TrainingLocationSelector from './TrainingLocationSelector'
import { assignedGpus, colabSessions, combinedRate } from './colab-sessions'

const FREE_KEEP_WARM_REASON = 'Free accounts, and accounts whose plan Google does not report, give the GPU back as soon as the queue is empty. Jobs already queued still run back to back on the same GPU.'

/** The Google Colab settings: account first, then how NAM-BOT should manage the GPU. */
export default function ColabSettingsSection(): JSX.Element {
  const available = useColabStore((state) => state.available)
  const ready = useColabStore(state => canSelectLocation(state, 'local'))
  const canUseColab = useColabStore(state => canSelectLocation(state, 'colab'))
  const authState = useColabStore((state) => state.authState)
  const settings = useColabStore((state) => state.settings)
  const status = useColabStore(state => state.status)
  const gpus = assignedGpus(status)
  const cleanup = colabSessions(status).find(session => session.cleanupPending)
  const colabBusy = colabSessions(status).some(session => session.jobId && session.runtime)
  const saving = useColabStore(state => state.isSavingSettings)
  const gpuOptions = useColabStore((state) => state.gpuOptions)
  const isLoadingGpuOptions = useColabStore((state) => state.isLoadingGpuOptions)
  const gpuOptionsError = useColabStore((state) => state.gpuOptionsError)
  const isSignInPending = useColabStore((state) => state.isSignInPending)
  const isSigningOut = useColabStore((state) => state.isSigningOut)
  const actionError = useColabStore((state) => state.actionError)
  const settingsError = useColabStore((state) => state.settingsError)
  const signIn = useColabStore((state) => state.signIn)
  const cancelSignIn = useColabStore((state) => state.cancelSignIn)
  const signOut = useColabStore((state) => state.signOut)
  const saveSettings = useColabStore((state) => state.saveSettings)
  const loadGpuOptions = useColabStore((state) => state.loadGpuOptions)

  const signedIn = authState.status === 'signed-in'
  const signingIn = isSignInPending || authState.status === 'signing-in'
  const tier = signedIn ? authState.account.tier : null
  useEffect(() => {
    if (signedIn && !useColabStore.getState().isLoadingGpuOptions) void loadGpuOptions()
  }, [signedIn, loadGpuOptions])

  if (!available) {
    return <p className="ui-text-body">Google Colab training is not available in this build of NAM-BOT.</p>
  }

  const update = (patch: Partial<ColabSettings>): void => {
    void saveSettings({ ...useColabStore.getState().settings, ...patch })
  }
  const fallbackUnavailable = settings.maxQueueWaitMinutes === 0
  const unitRate = gpus.length > 1 ? combinedRate(gpuOptions, gpus) : getUnitRateHint(gpuOptions, settings.preferredGpu, tier, gpus[0])
  const noEligibleGpu = gpuOptions.length > 0 && !gpuOptions.some(option => option.eligible)
  // Free and unknown plans give the GPU back as soon as the queue is empty, whatever is stored.
  const paid = tier === 'pro' || tier === 'pro_plus'
  const showRate = paid && (!noEligibleGpu || gpus.length > 0)
  const eligible = eligibleForParallelColab(authState)
  const limit = effectiveColabLimit(settings, authState)
  const savedTwo = settings.maxSimultaneousJobs === 2
  const pending = pendingLimitNotice(settings, authState)
  const canOptIn = eligible && settings.enabled
  const optIn = (): void => {
    if (signedIn && canOptIn) update({ maxSimultaneousJobs: 2, parallelSignedInAt: authState.account.signedInAt })
  }

  return (
    <>
      <div className="colab-intro">
        <NamBotWordmark />
        <p className="ui-text-body">{signedIn
          ? 'Training location applies to waiting and new jobs. Running jobs stay where they are.'
          : 'Train your models on Google’s cloud GPUs without installing Python or NAM locally. NAM-BOT uploads your training audio and automatically downloads the finished models.'}</p>
      </div>
      <div className="property-row">
        <span className="form-label">Google account</span>
        <div className="property-control" id="colab-account-control">
          {signedIn ? (
            <div className="colab-account">
              <span className="ui-text-body">{authState.account.email ?? 'Signed in to Google'}</span>
              <span className="queue-status-badge successful">{getColabTierLabel(authState.account.tier)}</span>
              <button type="button" className="btn btn-sm btn-secondary" disabled={isSigningOut || colabBusy}
                title={colabBusy ? 'Finish or stop all Colab jobs before signing out.' : 'Releases any Google GPUs and removes the sign-in from this computer.'}
                onClick={() => void signOut()}>
                {isSigningOut ? 'Signing Out' : 'Sign Out'}
              </button>
            </div>
          ) : (
            <div className="colab-account">
              <button type="button" className="btn btn-blue" disabled={signingIn} onClick={() => void signIn()}>
                {signingIn ? 'Waiting for Google' : needsReauth(authState) ? 'Sign In Again' : 'Sign in with Google'}
              </button>
              {signingIn && <button type="button" className="btn btn-secondary" onClick={() => void cancelSignIn()}>Cancel</button>}
              {signingIn && authState.status === 'signing-in' && authState.authUrl && (
                <a className="colab-link" href={authState.authUrl} target="_blank" rel="noopener noreferrer">Open the sign-in page again</a>
              )}
            </div>
          )}
          {signingIn && <p className="property-hint">Finish signing in in your browser, then come back to NAM-BOT.</p>}
          {authState.status === 'error' && <p role="alert" className="operation-error">{authState.message}</p>}
          {actionError && <p role="alert" className="operation-error">{actionError}</p>}
          {cleanup && <p role="alert" className="property-hint colab-idle-warning">{cleanup.message}</p>}
          {signedIn && !settings.enabled && !signingIn && (
            <div className="colab-account">
              <p className="property-hint">Colab training was turned off on this computer.</p>
              <button type="button" className="btn btn-sm btn-blue" onClick={() => update({ enabled: true })}>Restore Colab training</button>
            </div>
          )}
        </div>
      </div>

      <div className="property-row">
        <span className="form-label" id="training-location-label"
          title="Applies to waiting and new jobs across the queue.">Training location</span>
        <div className="property-control">
          <TrainingLocationSelector id="training-location" value={settings.trainingLocation}
            disabled={!ready} canUseColab={canUseColab} reasonId={!canUseColab ? 'colab-account-control' : undefined}
            onChange={target => void selectTrainingLocation(target)} />
          {settings.trainingLocation !== 'local' && <p className="property-hint">
            {!signedIn || !settings.enabled ? `${TRAINING_LOCATION[settings.trainingLocation]} is selected. Connect to Colab before queuing, or choose This computer.`
              : settings.trainingLocation === 'both' ? BOTH_TRAINING_HINT : 'Colab runs upload training audio to Google and may use paid compute units.'}
          </p>}
        </div>
      </div>
      {settingsError && <p role="alert" className="operation-error">{settingsError}</p>}
      {signedIn && (
        <>
          <div className="property-row">
            <label className="form-label" htmlFor="colab-gpu">GPU</label>
            <div className="property-control">
              <select id="colab-gpu" className="form-select" value={settings.preferredGpu} disabled={noEligibleGpu}
                title="Automatic tries L4 whenever Google offers it to your account, then T4. A healthy session stays in use."
                onChange={(event) => update({ preferredGpu: event.target.value })}>
                {buildGpuChoices(gpuOptions, settings.preferredGpu, tier ?? 'unknown').map((choice) => (
                  <option key={choice.value} value={choice.value} disabled={choice.disabled}>{choice.label}</option>
                ))}
              </select>
              {showRate && <div className="colab-account">
                <span className="property-hint colab-rate">{unitRate ?? 'Hourly rate unavailable'}</span>
                <ColabComputeHelp showRateNote />
              </div>}
              {isLoadingGpuOptions && <p className="property-hint">Asking Google which GPUs you can use...</p>}
              {noEligibleGpu ? (
                <div className="colab-account">
                  <span className="property-hint">Google offered no eligible GPUs for a new session.</span>
                  <button type="button" className="btn btn-sm btn-secondary" disabled={isLoadingGpuOptions} onClick={() => void loadGpuOptions()}>Retry</button>
                </div>
              ) : isPreferredGpuUnavailable(gpuOptions, settings.preferredGpu) && (
                <p className="property-hint">{isPreferredGpuUnavailable(gpuOptions, 'auto')
                  ? 'Automatic needs an eligible L4 or T4. Choose an available GPU to train on Colab.'
                  : 'Your saved GPU is not available to this account, so NAM-BOT picks one automatically.'}</p>
              )}
              {gpuOptionsError && (
                <p role="alert" className="operation-error">
                  Could not list GPUs: {gpuOptionsError} <button type="button" className="btn btn-sm btn-secondary" onClick={() => void loadGpuOptions()}>Retry</button>
                </p>
              )}
            </div>
          </div>

        </>
      )}
      {COLAB_FEATURES.parallelJobs && (signedIn || savedTwo) && (
          <div className="property-row">
            <label className="form-label" htmlFor="colab-job-limit">Maximum simultaneous Colab jobs</label>
            <div className="property-control">
              <select id="colab-job-limit" className="form-select" value={savedTwo ? 2 : 1} aria-describedby="colab-limit-hint"
                disabled={(!savedTwo && !canOptIn) || saving || isSigningOut}
                title="Each job uses its own GPU. Lowering the limit lets active jobs finish."
                onChange={event => event.target.value === '2'
                  ? optIn() : update({ maxSimultaneousJobs: 1, parallelSignedInAt: undefined })}>
                <option value="1">1</option>
                <option value="2" disabled={!canOptIn}>{pending ? '2 (saved, inactive)' : '2 (experimental)'}</option>
              </select>
              <p id="colab-limit-hint" className={`property-hint${canOptIn || pending ? ' colab-idle-warning' : ''}`}>
                {pending && `${pending} `}
                {canOptIn ? 'Two jobs use separate GPUs and can double compute unit usage. Google may allow only one.'
                  : !pending && 'Two jobs require a confirmed Colab Pro or Pro+ account with an email address.'}
              </p>
              {pending && canOptIn && <button type="button" className="btn btn-sm btn-secondary" disabled={saving || isSigningOut}
                onClick={optIn}>Enable 2 for this sign-in (experimental)</button>}
              {tier === 'unknown' && !gpuOptionsError && !noEligibleGpu &&
                <button type="button" className="btn btn-sm btn-secondary" disabled={isLoadingGpuOptions}
                  onClick={() => void loadGpuOptions()}>Retry plan check</button>}
              {limit === 2 && status.parallelRetryAt && gpus.length === 1 && (
                <p className="property-hint">The queue can use one GPU while it waits to request another.</p>
              )}
            </div>
          </div>
      )}
      {signedIn && (
        <>
          <div className="property-row">
            <label className="form-label" htmlFor="colab-keep-warm">Keep GPU ready (min)</label>
            <div className="property-control">
              <DraftNumberInput id="colab-keep-warm" className="form-input colab-minutes" min={0} max={120}
                title={paid
                  ? 'Keep at most one idle GPU ready for the next job. Set to 0 to release it after training.'
                  : FREE_KEEP_WARM_REASON}
                disabled={!paid} aria-describedby={paid ? undefined : 'colab-keep-warm-hint'}
                value={paid ? settings.keepWarmMinutes : 0} parse={(text) => readWholeNumber(text, 0)}
                onValueChange={(keepWarmMinutes) => update({ keepWarmMinutes })} />
              {paid && settings.keepWarmMinutes > 0 && <p className="property-hint colab-idle-warning">An idle GPU still uses compute units. Set to 0 to release it after training.</p>}
              {!paid && <p id="colab-keep-warm-hint" className="property-hint">Paid plans only. Queued jobs still run back to back on one GPU.</p>}
            </div>
          </div>

          <div className="property-row">
            <label className="form-label" htmlFor="colab-max-wait">Wait for a GPU (min)</label>
            <div className="property-control">
              <DraftNumberInput id="colab-max-wait" className="form-input colab-minutes" min={0} max={1440}
                title="How long to keep asking Google for a GPU. 0 waits as long as it takes."
                value={settings.maxQueueWaitMinutes} parse={(text) => readWholeNumber(text, 0)}
                onValueChange={(maxQueueWaitMinutes) => update({ maxQueueWaitMinutes })} />
              <p className="property-hint">0 waits as long as it takes.</p>
            </div>
          </div>

          <div className="property-row">
            <span className="form-label">If no GPU</span>
            <div className="property-control">
              <label className="property-check-option" title="When the wait above runs out, train the job on this computer instead. Needs a working local backend.">
                <input type="checkbox" checked={settings.fallbackToLocal} disabled={fallbackUnavailable}
                  aria-describedby={fallbackUnavailable ? 'colab-fallback-hint' : undefined}
                  onChange={(event) => update({ fallbackToLocal: event.target.checked })} />
                <span className="label-text">Train on this computer instead</span>
              </label>
              {fallbackUnavailable && <p id="colab-fallback-hint" className="property-hint">Set a maximum wait above to use this.</p>}
            </div>
          </div>

          <div className="property-row property-row-checkbox">
            <span className="form-label">On quit</span>
            <div className="property-control">
              <label className="property-check-option" title="Release all Google GPUs and stop their jobs on quit. Turn this off to let training continue using your Colab allowance. Idle GPUs are always released.">
                <input type="checkbox" checked={settings.releaseOnQuit} onChange={(event) => update({ releaseOnQuit: event.target.checked })} />
                <span className="label-text">Release Colab GPUs when NAM-BOT closes</span>
              </label>
            </div>
          </div>
        </>
      )}
    </>
  )
}
