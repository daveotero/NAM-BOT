# Train on Google Colab

> **In development.** Colab training is built into the app but is not in a released version of NAM-BOT. See [what has been verified against real Colab](#verified-against-real-colab) and what has not.

NAM-BOT can train a job on a Google GPU instead of your computer. It signs in to your Google account, asks Colab for a GPU, uploads the audio, trains, downloads the model into your output folder and gives the GPU back. You do not open Colab or a notebook.

Use it when your computer has no suitable GPU, or when you want to keep it free for other work.

## Before you start

- A Google account. A free account works; Google decides whether and when it gets a GPU.
- A computer that **stays on, awake and online** while a job runs. Training happens on Google's machine, but NAM-BOT has to stay connected to it. In testing, Colab took back a free GPU about 10 minutes after the connection was no longer attached.
- No local Python setup is needed for Colab jobs: NAM and the latency analyzer run on Colab's machine. A local Conda environment is only needed for local training, including the local fallback below.

### What Google allows

Colab is Google's service, with Google's rules. Google's [Colab FAQ](https://research.google.com/colaboratory/faq.html) says free resources are not guaranteed, that Colab prioritizes people actively working in notebooks, that some uses of free runtimes "may be terminated at any time without warning", and its [pricing page](https://colab.research.google.com/signup) says free users should not rely on code continuing in the background. Google offers an [official API](https://developers.google.com/colab/api/reference/rest) for software like NAM-BOT, but does not say how those free-tier rules apply to it. A free GPU can be refused or taken back. See [Colab limits and policy](colab-limits-and-policy.md) for the sources.

## Sign in

1. Open **Settings > Google Colab** or select **Training location** in the status bar.
2. Choose **Sign in with Google**. Your normal web browser opens.
3. Choose the account and allow access, then return to NAM-BOT. **Cancel** stops a sign-in you no longer want, and **Open the sign-in page again** reopens it.
Signing in makes Colab available. It leaves **Training location** unchanged. If you turned off Colab in an earlier version and stayed signed in, select **Restore Colab training** to use it again. The browser shows confirmation after NAM-BOT accepts the sign-in.

NAM-BOT asks for Colab access ("Read, write, and delete your Colab resources") and for your account's identity and email address (the `openid` and `email` scopes), which it uses to show who is signed in. It does not ask for your Drive, Gmail or password. The sign-in is saved encrypted by your operating system (Windows data protection or the macOS Keychain). If your system offers no encryption, it lasts only until you close NAM-BOT.

Finish or stop active Colab training before signing out. **Sign Out** requests release of any idle GPUs and removes the sign-in from this computer. If the release could not be confirmed (for example you were offline), NAM-BOT says so and checks again when you sign back in with that account. You can also remove NAM-BOT's access on your [Google Account's connections page](https://myaccount.google.com/connections).

If this build says Colab training is not available, it was built without a Google sign-in client.

*Not finished:* until NAM-BOT's Google project is published, only listed test accounts can sign in and the sign-in expires after 7 days.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Training location | This computer | Choose **Google Colab** or **Both** for waiting and new jobs. Signing out keeps the selection. Reconnect or choose **This computer** before queuing. |
| GPU | Automatic (recommended) | NAM-BOT asks for a standard L4 whenever Google lists it as eligible, regardless of plan. If L4 is unavailable, it tries an eligible standard T4. Other GPUs and high-memory variants require an explicit selection. An eligible manual selection also falls back to T4 on capacity. A healthy session is reused. |
| Maximum simultaneous Colab jobs | 1 | Confirmed Pro and Pro+ accounts can choose **2 (experimental)** for this sign-in. Each job uses a separate GPU. |
| Keep GPU ready (min) | 10 | **Paid plans only.** Keep at most one idle GPU ready for the next job, up to 120 minutes. Set to 0 to skip the extended wait. |
| Wait for a GPU (min) | 0 | How long to keep asking when Google has no GPU for you. 0 waits as long as it takes. |
| Train on this computer instead | Off | When the wait runs out, or Google has blocked the account, trains the job locally. Needs a maximum wait to turn on, and a working local environment. |
| Release Colab GPUs when NAM-BOT closes | On | On quit, NAM-BOT requests cancellation of active jobs and release of their GPUs. With this off, training can continue and spend compute units. NAM-BOT requests release of idle GPUs either way. If you quit offline, check **Runtime → Manage sessions** in Colab. |

On a free plan, or when Google does not report your plan, NAM-BOT requests GPU release about 30 seconds after the last job. Jobs already queued still run back to back on the same GPU.

On a paid plan, an idle GPU can still spend compute units. Set **Keep GPU ready** to 0 to limit the idle wait to about 30 seconds.

### Two simultaneous Colab jobs (experimental)

Choosing **2** can double compute unit usage. Settings shows a combined hourly estimate when both rates are available. Google decides whether you can have a second GPU. This option has been tested with simulated sessions only.

NAM-BOT requests another GPU only when a separate job is ready. If Google has no eligible second GPU or limits the number of sessions, the existing GPU keeps working through the queue. Both requests share the same account limits and retry schedule. An explicit account block stops new Colab jobs on both GPUs.

When there is no more work for the extra GPU, NAM-BOT requests its release after about 30 seconds, even on a paid plan. **Release Now** acts only on the idle GPU shown beside it.

You can change the limit mid-queue. Lowering it leaves assigned jobs running. A new sign-in requires a new opt-in. Free and unverified plans, and accounts without a confirmed email, stay at one.

If you saved **2** and the plan check fails at startup, Settings shows **2 (saved, inactive)**. You can select **1** even offline. Otherwise, **2** takes effect automatically once Google confirms the paid plan and email for the same sign-in. NAM-BOT checks again on reconnect, when you retry the GPU list and before training with an unverified plan.

If the GPU list fails to load or Google offers no eligible GPUs, choose **Retry** to check again. Settings also refreshes the list when you reconnect. **Automatic** is unavailable unless Google offers an eligible standard L4 or T4. Check the rate before selecting a GPU. Changing the preference during a capacity wait affects the next request. NAM-BOT checks eligibility again after the wait and keeps using a healthy GPU already assigned.

If giving a GPU back fails, for example because the connection dropped at that moment, the status says so and NAM-BOT tries again by itself: after 1 minute, then 2, then every 5, and again the next time it starts.

Google can finish assigning a GPU after you cancel a request. NAM-BOT saves the runtime ID locally before asking for a GPU and checks for that specific runtime after cancellation or restart. While the outcome is unknown, it blocks new GPU requests. If you see **Colab GPU release is unconfirmed**, keep NAM-BOT open and signed in to the original account. Check **Runtime > Manage sessions** in Colab for a GPU that may still be using compute units. Cleanup cannot run while NAM-BOT is closed.

If a release can’t be confirmed, NAM-BOT remembers it through restart and checks again before requesting another GPU. If you switch accounts, a warning stays visible. Return to the original account to finish cleanup. NAM-BOT leaves the other account’s sessions alone. A temporary lookup failure during recovery also keeps the original assignment: **Resume Queue** keeps checking for the trainer until Google confirms its state.

If you stop a job offline, its trainer may still be running. NAM-BOT withholds that GPU from the queue and retries release when it can reach Google. If your sign-in expires during recovery, the job stays queued for reconnection. Sign in again with the original account. An unverified trainer can keep spending compute units while you are signed out. Check **Runtime → Manage sessions** in Colab if you need to stop it immediately.

If Google never returned an operation ID, the record expired, or a completed request produced no visible GPU, NAM-BOT checks for the exact runtime repeatedly. After at least 15 minutes of missing results and a successful session listing that also shows no matching GPU, the queue can proceed. NAM-BOT keeps the ID for another 24 hours to catch and release a late allocation. An operation still in progress continues to block reassignment. A late refusal still counts toward Google's wait time.

## Train a job on Colab

1. Create or edit a job.
2. In the status bar, open **Training location** and choose **Google Colab**. If you need to sign in, use the shortcut here. Your edits stay in place.
3. Save and queue the job as usual.

Choose **Both** to train one local job alongside your Colab jobs. Each job trains in one place. NAM-BOT asks for confirmation on each queue action because it may upload the audio to Google and spend compute units. See [how the queue chooses a location](jobs-system.md#how-colab-jobs-take-turns).

On a confirmed free plan, NAM-BOT explains the limits of free GPUs before your first Colab job. When the plan is unknown, the confirmation warns that paid compute units may apply. **Both** shows the estimated combined rate of assigned GPUs separately from the possible cost of a new GPU. If any assigned rate is missing, the total is unknown.

On upgrade from per-job locations, the queue starts at **This computer**. Interrupted Colab runs remain attached to Colab. Choosing a cloud option asks permission for waiting local jobs. Cancel leaves the queue and selection unchanged. Presets, training mode, filenames and reports work the same way in both locations.

## What NAM-BOT does while you wait

The job card shows the GPU and current step. Setup, retry, and recovery messages appear below that line. The Dashboard shows the Google GPU separately when no job card does.

To check your compute units, select the info button beside the phase in Jobs or Dashboard, then **Check in Colab**. The link opens Google's welcome notebook in your browser. Use the same Google account as NAM-BOT and choose **Runtime → View resources**. Press Escape or click outside the help to dismiss it. On paid plans, the same link appears beside the hourly rate in **Settings > Google Colab**.

| Status | Meaning |
| --- | --- |
| Requesting a GPU | Asking Google. |
| Waiting for a GPU | Google refused for now. NAM-BOT counts down to the next try. Nothing for you to do. |
| Starting the GPU | A GPU was assigned and is booting. |
| Preparing | Installing Neural Amp Modeler on it and uploading your audio. |
| Training | Same progress and ESR graph as local training. |
| Reconnecting | The connection dropped. NAM-BOT reconnects. |
| Downloading results | Copying the model and reports to your computer. |
| GPU ready | The GPU is idle. **Release Now** skips its countdown. On paid plans, **Keep GPU ready** applies to at most one GPU. The extra GPU gets about 30 seconds, as does any GPU when the setting is 0 or the plan is free or unverified. |
| Releasing the GPU | Giving it back. |
| Needs attention | Read the guidance card below the status. |

### Waiting for a GPU

NAM-BOT retries slowly on purpose.

- After Google refuses, it asks again **15 minutes** later.
- When Google says requests are coming too fast (a rate limit), the wait doubles each time: 15, 30, then at most **60 minutes**.
- The wait is remembered if you close and reopen NAM-BOT, so restarting does not skip it. Signing out and in again with the same Google account does not skip it either; a different account starts without it.
- NAM-BOT limits new GPU starts to three in 15 minutes per account. A GPU Google assigns after cancellation or a limit change counts even if released immediately. Changing accounts and returning preserves the original account’s wait.
- With **Wait for a GPU** at 0 it keeps trying. With a limit, the job then trains locally if that option is on, and otherwise fails.

### Reconnects and restarts

**A dropped connection** only interrupts the link: training carries on, and NAM-BOT reconnects and catches up on the log. A connection that stalls counts the same: every request to Google or the GPU gives up after a set time (15 to 60 seconds for small ones, 5 minutes for a piece of an upload, 10 for a download), and stopping a job does not wait for a request that is still out.

**If Google takes the GPU back**, NAM-BOT gets a new one by itself. It copies the training checkpoints to your computer after the first validation and then every 5 minutes. It continues from the last one when there is one; otherwise it starts the training again. The job says which. If continuing from a checkpoint fails, it starts over. After **3 restarts** of one job, NAM-BOT gives up and the job fails.

**Long sessions:** NAM-BOT assumes a session lasts at most 12 hours, and 24 on Colab Pro+, the only plan Google states a longer limit for. It warns 30 minutes before, and gives a new job a fresh GPU when less than 90 minutes remain. Google may end a session sooner.

**If NAM-BOT closes during a job:** with **Release Colab GPUs when NAM-BOT closes** on (the default), quitting requests cancellation. After a crash, or with that setting off, NAM-BOT reconnects at the next start to each surviving run. If Google cannot be reached at that moment, NAM-BOT keeps looking for its GPU. Normally, NAM-BOT requests a stop if the queue hasn’t picked up the run within 5 minutes of finding it. A job awaiting sign-in verification is exempt from that timer. Removing the waiting job requests a stop immediately. If Colab already took the GPU back, the job waits in the queue and **Resume Queue** trains it from the start. Colab takes back a GPU nobody is connected to, so reopen soon. See [restart recovery](jobs-system.md#train-on-google-colab).

At startup NAM-BOT checks whether the trainer is still running or has finished. If Colab can’t confirm the trainer’s status, NAM-BOT keeps the saved run and retries the check without releasing the GPU. It downloads completed results. If the GPU is still there but the trainer stopped without a result, the job waits for **Resume Queue**.

Reconnecting to an existing training run does not authorize a fresh upload. If your sign-in changed or an older run lacks permission, sign in to the original account and choose **Google Colab** or **Both** under **Training location** to approve restarting it. Approval lets an unpaused queue continue immediately. A paused queue still needs **Resume Queue**.

### Canceling a job

Choose **Stop** on the job’s card in Jobs or Dashboard. **Discard & stop** requests cancellation without downloading partial results. Once a validated checkpoint reaches your computer, **Save Snapshot** saves a model and keeps training, and **Save & stop** saves a model and requests a clean finish.

After a confirmed stop, the next queued job can reuse the GPU. On paid plans, only one idle GPU can stay ready for your set minutes. NAM-BOT requests release of the extra GPU after about 30 seconds unless another job starts on it.

**Force Stop** marks the selected job canceled without waiting for confirmation. If you’re offline or the stop is unconfirmed, the trainer may keep using compute units. NAM-BOT withholds that GPU from reuse and retries release. Check **Runtime → Manage sessions** in Colab with the same Google account.

## Verified against real Colab

On 2026-12-10 and 2026-12-12 the finished engine ran against Google's service on a paid (Pro) and a free account. The tests used short trainings with the default A2 preset, a 27 MB capture pair and T4 GPUs. These are single observations, not guarantees.

| Behavior | Result |
| --- | --- |
| A 20-epoch job, from asking for a GPU to the downloaded model | Done on both accounts in under 4 minutes. A GPU was assigned in about 3 seconds, NAM installed in 5 to 7, and the upload took 7 to 30. The latency analyzer ran on Colab. |
| Training output shown in NAM-BOT | Byte for byte the same as the log on Colab. |
| Several jobs on one GPU | Five jobs in a row on one paid GPU. Later jobs started in 2 seconds, with NAM already installed and the audio already uploaded. |
| Internet cut for 45 seconds during training | Showed **Reconnecting**, then **Offline**. It caught up afterwards with nothing lost or repeated. |
| NAM-BOT quit without warning during training | The next start found the run and reconnected (**Reconnected to the training run on Colab**). The last 15 seconds or so of output before the quit were shown twice. |
| Canceling during training | Stopped in about 9 seconds. The GPU was kept for the next job. |
| GPU lost during training (deleted from outside NAM-BOT) | A packed A2 run continued from the last copied checkpoint on a new GPU, without starting over, and finished with a working model. Three times, from epochs 16, 9 and 12. |
| Keeping the GPU ready on a paid plan | Released when the set time ran out. |
| Free account | Only the T4 was offered. One job ran and the GPU was released 30 seconds after it. |
| GPUs left behind | None. Every test ended with no runtimes on either account. |

Found and fixed in these tests:

- A lost GPU took 34 to 60 seconds to notice, because requests to it hung until their time limits. Meanwhile the status said training was still running there. NAM-BOT now asks Google as soon as the connection drops, and noticed the loss within about a second on 2026-12-12.
- A new GPU can answer "not ready" for a few seconds while it starts. NAM-BOT showed this as **Reconnecting**, and said training was running before it had started. It now shows **Starting the GPU**.

### Not yet verified against real Colab

- **Long runs**: hours of log polling every 2 seconds, and Google's session time limits.
- **A GPU Google takes back by itself.** The tests deleted the GPU themselves. Google's own reclaim may look different.
- **Which model is chosen as best after a resumed run.** The model came from the epochs after the resume. Whether earlier, better epochs were still considered was not checked.
- **Refusals**: waiting for a GPU, the rate limit, the account block and the too-many-sessions answer. No test was refused. These are handled from Google's documentation and the reason names in Google's VS Code extension.
- **Sign-in in the app.** The tests used saved sign-ins.
- **Compute units.** The paid account held a T4 for about 33 minutes across both days, about 0.7 units at the 1.32 units an hour measured earlier. That figure is our estimate: NAM-BOT still cannot read the balance, and whether Google bills a GPU in the minute or so after it is deleted is not known.

## What to expect on a free account

Measured on 2026-12-09 with the default A2 preset, **200 epochs** and a 27 MB capture pair. These are observations, not promises.

| | Measured |
| --- | --- |
| GPU | T4 |
| Time to get a GPU, when one was available | A few seconds |
| Installing NAM on it | About 4 seconds |
| Training 200 epochs | About 26 minutes (about 7.7 seconds an epoch) |
| Back to back on one GPU | Six runs, 2 h 35 min, no disconnects |
| After about six GPU requests in a few minutes | Refused for about 40 minutes |

- **Long jobs take hours.** The default preset uses auto convergence with a 2,000-epoch maximum. At the measured speed, a run that used all 2,000 epochs would take a little over 4 hours. Fewer epochs or a faster convergence level finish sooner.
- Google states free notebooks run for **at most 12 hours**, and publishes no idle timeout or cooldown.
- Queue several jobs together. One GPU can train them in turn without asking for a new one.

On a paid plan, the same run used about 0.6 compute units on a T4 (25.8 minutes) or an L4 (12.7 minutes). An A100 was no faster than an L4 for this model. NAM-BOT cannot show your unit balance; check it in Colab's resource panel or your Google account. When units run out, Google treats the account as free.

## Privacy

Uploaded to the Colab machine assigned to your account:

- the input and output audio for the job, with their filenames;
- the generated training settings and NAM-BOT's training script;
- while training, any save or stop request you make.

Downloaded to your computer: the model, checkpoints, plots, training log and metrics. While training, checkpoints are also copied to the job's workspace so a lost GPU does not cost the whole run.

Your Google email address is read at sign-in to show which account is in use, and is stored with the encrypted sign-in on this computer. NAM-BOT keeps a one-way fingerprint of the address in session and queue records to match account waits, pending GPU requests and interrupted runs to the original account. A separate sign-in timestamp records permission to upload.

Not sent: your other files, your Google Drive, or NAM-BOT's settings and job list. Nothing goes to a NAM-BOT server; your computer talks to Google directly.

Releasing the GPU deletes the Colab machine and the files on it. While a GPU is kept ready, or while a job trains on after NAM-BOT closed (**Release Colab GPUs when NAM-BOT closes** off), files stay on that machine until it is released or Google reclaims it. Google's handling of data on Colab is covered by the [Colab terms](https://research.google.com/colaboratory/tos_v6.html) and [Google's privacy policy](https://policies.google.com/privacy).

## Troubleshooting

NAM-BOT shows a card with advice when something needs explaining.

| Card is about | What is happening | What you can do |
| --- | --- | --- |
| Usage limit reached (`quota-exhausted`) | Google will not give this account a GPU for a while, or the account already has as many Colab sessions open as Colab allows. | Leave NAM-BOT open to keep trying, close Colab sessions you do not need, train locally, or buy compute units. |
| No GPU free (`capacity-unavailable`) | Google has no GPU for this account right now. | Wait. |
| Account blocked (`account-blocked`) | Google refused to start a GPU for suspected abusive activity. | See below. |
| GPU taken back (`runtime-reclaimed`) | Google ended the session during or between jobs. | Check what the job says about resuming. Shorter runs lose less. |
| Reconnecting (`reconnecting`) | The link to the GPU dropped. | Wait. Check your network if it continues. |
| Session limit near (`session-limit-approaching`) | The GPU is close to the longest session Google allows. | Let NAM-BOT handle it; avoid queueing more long jobs on it. |
| Sign in again (`reauth-required`) | The saved sign-in expired or was removed. | Choose **Sign In Again**. |
| Offline (`network-offline`) | NAM-BOT cannot reach Google. | Restore the connection soon, or the GPU may be reclaimed. |
| Free account tips (`free-tier-tips`) | General advice for free accounts. | No action needed. |
| Units unknown (`units-unknown`) | NAM-BOT cannot read your compute-unit balance. | Open the info button and choose **Check in Colab**, then **Runtime → View resources**. |

### When Google refuses a GPU for a specific reason

| Google's reason | What NAM-BOT does | What you can do |
| --- | --- | --- |
| Account blocked (`DENYLISTED`) | Fails the job at once, or trains it locally if that option is on. It does not ask Colab again, even for later jobs, until you sign in again. Google's message says the block does not affect other Google products. | Read Colab's [usage limitations](https://research.google.com/colaboratory/faq.html#limitations-and-restrictions). If Google lifts the block, sign out and sign in again. |
| Usage time used up (`QUOTA_EXCEEDED_USAGE_TIME`) | Waits and tries again on the schedule above. | Leave NAM-BOT open, train locally, or buy compute units. |
| Too many active GPUs (`TOO_MANY_ACTIVE_RUNTIMES`) | Releases a leftover GPU that NAM-BOT started and asks again. It never deletes others; if none is its own, it waits. | Close other Colab sessions in **Runtime > Manage sessions**. |

Other problems:

| Problem | Next step |
| --- | --- |
| **Google Colab** is greyed out | Open **Training location** in the status bar and sign in or restore Colab training. |
| A saved GPU says it is not available | Your plan does not include it now. NAM-BOT picks one automatically. |
| Sign-in fails for a work or school account | Your administrator may block third-party apps or Colab. Use a personal account or ask them. |
| A paid GPU seems to be left running | For an idle GPU, choose **Release Now**. For an active job, use **Stop** on its card. If you’re unsure whether the session ended, check **Runtime → Manage sessions** in Colab. |

Do not sign in with a second account to get around a limit: Google forbids using multiple accounts that way.
