# Diagnostics

Diagnostics checks whether NAM-BOT can reach your training environment, use its accelerator, and launch training. Start here if setup fails, training runs on an unexpected device, or a job will not start.

![Diagnostics showing Google Colab and the four local readiness checks above the Actions section](screenshots/diagnostics.png)

The screenshot shows an example NVIDIA environment and a simulated Google Colab Pro connection. Your device and environment details will reflect your own machine.

## Run the checks

Open **Diagnostics** from the sidebar. NAM-BOT does not run these checks at launch, because each one starts Conda and Python. Opening Diagnostics runs every check that has not run this session. Until then, the page shows the last saved results with the date they were checked. Choose **Re-check All** after changing Settings, installing packages, or applying a repair.

NAM-BOT keeps the last result of each check for the current environment and workspace. Changing either setting, or updating NAM-BOT, clears them. Before an A2 job starts, the queue reads the installed NAM version itself if it is not yet known this session, so training does not wait for Diagnostics.

The page has four sections: **Overview**, **Actions**, **Check matrix**, and **Advanced details**. Start with Overview, follow the repair in Actions, then re-check. A successful Backend check alone does not establish that the whole training setup is ready.

## Read the four local overview tiles

| Check | What it tells you |
| --- | --- |
| Backend | Whether NAM-BOT can reach Conda, the selected environment, Python, NAM, and its training command. |
| Accelerator | Whether PyTorch in that environment can use a supported GPU, or is running on CPU. |
| Training Launch | Whether NAM-BOT can start the process used for training and access its workspace. |
| NAM Version | The installed Neural Amp Modeler version, update information, and A2 compatibility. |

The status labels help distinguish a failure from advice:

- **PASS**: the check is ready. A CPU environment can pass when no NVIDIA GPU is detected.
- **CHECK**: read the recommendation. This can indicate a setup mismatch or an available package update; it does not always block training.
- **FAIL**: the check failed. Follow its repair guidance before retrying the affected operation.
- **SKIP**: the check has not completed or a result is not yet available.

CPU training is a valid choice. If NAM-BOT sees an NVIDIA GPU on the computer but the selected environment has CPU-only PyTorch, it flags the mismatch so you can decide whether to install a CUDA build. AMD ROCm and Apple MPS readiness are reported separately from NVIDIA driver detection.

The NAM Version tile checks the Python package used for training. It reports **Not detected** when the selected environment has no NAM installation NAM-BOT can read. Updates to the NAM-BOT desktop app are handled separately through [About and Check for Updates](about.md). A2 presets require `neural-amp-modeler` 0.13.0 or newer.

## Google Colab problems

Backend, Accelerator, Training Launch, and NAM Version describe your **local** environment. A failing local check is not meant to stop a [Colab job](colab-training.md), unless you rely on the local fallback.

Colab is reported separately:

- The **Google Colab** tile in Overview and on Dashboard shows **Not connected** with a setup shortcut, or the connection or session state with the plan and assigned GPU when known. Colab is optional.
- The **Google Colab** group in the Check matrix lists sign-in, plan, the queue's **Training location** when connected, and any current session. A session can still be finishing after you switch to **This computer**.
- When this computer has no usable GPU, a panel suggests Colab with **Set Up Google Colab**.

These show what NAM-BOT knows about your account; they do not request a GPU or confirm that Google will provide one. For a job that is waiting or failed, read its status and guidance card, then the [troubleshooting tables](colab-training.md#troubleshooting).

## Follow the Actions section

**Actions** puts the primary repair first, with an explanation, **How To Fix** steps, commands where needed, and a result to verify. **Open Settings** takes you to the configuration when the fix involves the environment or a folder.

On Windows, run the copied commands in **Anaconda Prompt (CMD)**; quoted executable paths in these blocks use CMD syntax. On macOS, use **Terminal**. The commands target the environment selected in Settings. Review them before running; opening Diagnostics does not install or repair packages. Return to NAM-BOT and choose **Re-check All** afterward.

When the checks pass, Actions shows **Ready To Train**. This confirms the environment and launch checks; a real training job still needs valid audio, a compatible preset, and enough resources.

| What you see | Where to start |
| --- | --- |
| Conda or the environment cannot be found | Check the executable path and environment name or prefix in [Settings](settings.md). |
| Python works, but NAM is missing or too old | Follow [Install Neural Amp Modeler](setup-guide.md#install-neural-amp-modeler) in the selected environment. |
| A GPU is visible, but PyTorch cannot use it | Follow the matching [hardware setup path](setup-guide.md#create-a-new-environment), then re-check. |
| Backend passes, but Training Launch fails | Read the launch repair. Check the workspace location and, on macOS, any reported application or helper permissions. |
| Lightning is blocked by the safety check | Follow the [Lightning security block](setup-guide.md#lightning-security-block) instructions. |
| Diagnostics itself could not complete | Read the error and choose **Re-check All** to retry. |

## Inspect individual results

**Check matrix** lists the checks behind the summaries, grouped by Backend, Accelerator, Training Launch, and NAM Version. Read the message beside a failing row; it can include a suggested fix or output from the failed command.

Under **Advanced details**, choose **Show Details** to see the exact environment and machine information used by the checks. This includes Python and package versions, the Python executable, GPU and driver details, CUDA/ROCm/MPS availability, the workspace, and application launch information. These details help identify cases where packages were installed in a different environment from the one NAM-BOT is using.

## Share a troubleshooting export

Inside Advanced details, **Troubleshooting Export** offers:

- **Copy AI Prompt**: a troubleshooting prompt with the current results, host context, and prepared repair commands.
- **Copy Raw JSON**: the diagnostic results in a structured format.
- **Show AI Prompt** and **Show Raw JSON**: previews you can review before copying.

These tools are available even when all checks pass. They copy text to your clipboard; NAM-BOT does not send it to an AI service or post it anywhere.

Review the preview before sharing it. Diagnostic exports include local environment and path details, unlike the limited fields included in a training report. Remove anything you do not want to publish, then include the relevant export when asking for help or [reporting an issue](https://github.com/daveotero/NAM-BOT/issues).
