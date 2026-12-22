# Dashboard

The Dashboard gives you a quick view of active training, your training record, and the environment NAM-BOT is using. Open [Jobs](jobs-system.md) when you want to create, queue, edit, or export a run.

![Dashboard showing an active training run, lifetime statistics, and diagnostic summaries](screenshots/dashboard.png)

The screenshot uses an example session with recorded training metrics.

## Job counts

The counter strip reflects the drafts and history currently retained in Jobs:

| Count | Includes |
| --- | --- |
| Drafts | Saved jobs that have not been queued. |
| Queued | Jobs waiting to run or being validated. |
| Training | Jobs preparing, running, stopping, or finalizing. |
| Completed | Successful runs still in Jobs history. |
| Errors | Failed and canceled runs still in Jobs history. |

These counts can change when you clear Jobs history. The lifetime totals in **Training record** are kept separately.

## Follow an active run

**Active Training** appears while a job is preparing, training, stopping, or finishing its exports. The card shows progress and the live ESR chart as results arrive. ESR measures the model's error against the recorded output; lower values indicate a closer fit on that validation data.

Use **Show Details** to inspect the run's preset, training mode, latency alignment, epochs, checkpoints, and device. **Show Logs** opens the training output and refreshes it while the run is active.

For **Auto convergence**, the progress percentage measures how much of the maximum epoch limit has been used. Training can finish earlier when the selected convergence level is reached. Fixed-epoch runs also display convergence feedback, but that feedback does not stop them. See the [Jobs guide](jobs-system.md) for choosing a training mode.

**Stop** asks before it ends the run, with the same choices as in Jobs: **Save & stop**, **Discard & stop**, or **Keep training**. See [stop choices](jobs-system.md#export-during-training-and-stop-choices). To save a model while training continues, open Jobs; **Save Snapshot** is available there once the run has a usable checkpoint.

If a run stops responding, the card can offer **Force Stop**. Stop controls disappear during finalization while NAM-BOT finishes processing the model. Action errors appear on the card; an error from a stop choice appears above the active runs.

## Google Colab session (in development)

The **Google Colab** tile is always in the Diagnostics summary. **Not connected** is normal if you train locally. Select **Set up Colab** to open Settings. When connected, the tile shows the plan and session state, including the assigned GPU when known. Open Diagnostics for account and session details.

The status bar shows **Training location** for the queue separately from local backend health and the device for each active run. Select it to change where waiting jobs train or sign in to Google. A Colab run can still be finishing after you switch to **This computer**. Local fallback appears beside the device.

Each Colab job has its own GPU label, progress and controls. With [two simultaneous Colab jobs](colab-training.md#two-simultaneous-colab-jobs-experimental), the summary lists both GPUs. **Release Now** affects only the idle GPU beside it. Select the info button next to a Colab training phase for plan details and **Check in Colab**. Setup, retry, and recovery messages stay visible on the card.

*Not in a released version yet.* A Colab run appears under **Active Training** with its Colab status on the card, and can run at the same time as a local run. A separate **Google Colab** panel appears for what no job card shows: an idle GPU (with a countdown and **Release Now**; about 30 seconds on free plans), a training left running from before a restart, a problem with no job attached, or an expired sign-in (**Sign In Again**). The panel is hidden when there is nothing to report. See [what NAM-BOT does while you wait](colab-training.md#what-nam-bot-does-while-you-wait).

## Lifetime training record

**Training record** keeps these totals even after finished jobs are cleared:

| Total | What it counts |
| --- | --- |
| Completed runs | Successful training jobs. A packed run counts once, regardless of how many submodels it contains. |
| Training time | Recorded start-to-finish time for finished runs, including failed and canceled runs. |
| Epochs trained | Recorded completed epochs from finished runs, including runs that ended early. |
| Most-used preset | The preset used for the most successful runs. |

The recent-runs table shows up to five successful runs, newest first, with model name, preset, local completion time, and duration. There is no age cutoff.

- **×** hides one row from the Dashboard.
- **Clear all** hides all currently completed runs from this list, including older rows beyond the five shown.

Hiding rows does not delete Jobs history, models, or reports, and does not change lifetime totals. New completions appear normally. To open a model's folder or save a report, find the finished run in Jobs.

NAM-BOT imports the history it still has when creating the training record. Runs cleared before this feature was installed cannot be recovered. Missing durations and epoch counts are left out rather than estimated; interrupted runs can therefore contribute incomplete statistics.

If the record file is damaged, NAM-BOT restores its backup copy. If neither copy can be read, for example after downgrading from a newer NAM-BOT, it renames both to `training-statistics.unreadable-<date>.json` in the NAM-BOT data folder and starts a new record from the runs still in Jobs. A notice names the kept file for the rest of that session; keep the file if you need support. Clearing Jobs keeps working either way. If the record still cannot be loaded, the Dashboard shows **Statistics unavailable** with **Retry**.

## Check environment health

The four local **Diagnostics** tiles summarize Backend, Accelerator, Training Launch, and NAM Version. The Dashboard does not run these checks. Each check starts Conda and Python, so at launch the tiles show the last saved results, with the date they were checked. **PASS** means a check is ready, **CHECK** needs attention, **FAIL** reports a failed check, and **SKIP** means there is no result yet. A tile reads **Not checked** until a check has run for the current environment.

Choose **Open diagnostics** for repair steps, fresh checks, and troubleshooting exports. Opening it runs any check that has not run this session. The [Diagnostics guide](diagnostics.md) explains what each check covers.

The bottom status bar stays available throughout the app. Its backend and accelerator items open Diagnostics; its current job and queue items open Jobs.
