<p align="center">
  <a href="https://github.com/daveotero/nam-bot/releases/latest">
    <img src="./docs/assets/banner.svg" alt="NAM-BOT - Neural Amp Modeler training manager" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/daveotero/nam-bot/releases/latest"><img src="https://img.shields.io/github/v/release/daveotero/nam-bot?style=flat-square&label=release&color=27272a&labelColor=141417" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS-27272a?style=flat-square&labelColor=141417" alt="Windows and macOS" />
  <a href="./LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-27272a?style=flat-square&labelColor=141417" alt="MIT license" /></a>
</p>

<p align="center">
  A desktop front end for <a href="https://github.com/sdatkinson/neural-amp-modeler">Neural Amp Modeler</a>.<br />
  Queue amp and pedal captures, follow training progress, and export <code>.nam</code> models on your own computer, on a Google Colab GPU, or on both at once.
</p>

<p align="center">
  <a href="https://github.com/daveotero/nam-bot/releases/latest"><strong>Download</strong></a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#jobs-and-queueing">Jobs</a> ·
  <a href="#presets-and-packed-models">Presets</a> ·
  <a href="#user-guides">Guides</a> ·
  <a href="https://github.com/daveotero/nam-bot/issues">Issues</a>
</p>

![NAM-BOT Dashboard running one capture locally on an RTX 4090 and another on a Google Colab L4 GPU](./docs/screenshots/dashboard.png)

## What it does

- **Local, Google Colab, or both.** Train on your own GPU or CPU, sign in with Google to use a Colab GPU without installing Python locally, or set **Training location** to **Both** to run one job in each place at the same time.
- **Queueing and batches.** Drop a single capture or a whole folder into Jobs, reorder waiting runs, or reuse a finished run as a template.
- **Auto-align and auto convergence.** Measure capture delay automatically for standard NAM training signals, and let training stop when validation error settles (Fast, Balanced, or Obsessive) or run a fixed epoch count.
- **Live ESR curves and snapshots.** Follow per-submodel validation error and live trainer logs in the app, export **Save Snapshot** checkpoints while training continues, or finish early with **Save & stop**.
- **Packed A2 models and shareable presets.** Includes A2 Standard, A2 Heavy 12, and A2 Ultra 20 packs alongside A1 presets. Customize recipes, choose which submodels to train per run, and export or import presets with creator info.
- **Training reports.** Optionally save a PNG summary or an offline interactive HTML report beside each `.nam` model.

## Getting started

Switch between local and cloud training at any time from the status bar. Waiting jobs follow your selection, and running jobs finish where they started.

| Mode | What you need | Hardware | Notes |
| --- | --- | --- | --- |
| **Google Colab** | A Google account | Cloud GPU (free or paid) | No local Python or Conda setup, and no notebook to open |
| **This computer** | Conda env with PyTorch + NAM (`0.13.0+` for A2) | NVIDIA CUDA, Apple Silicon MPS, supported AMD ROCm, or CPU | No audio uploads and no usage limits |
| **Both** | Both of the above | Your computer + a Colab GPU | Runs one local job and one Colab job at the same time |

### Google Colab (no local Python needed)

1. [Download](https://github.com/daveotero/nam-bot/releases/latest) and install NAM-BOT.
2. Open **Settings → Google Colab** and choose **Sign in with Google**.
3. Set **Training location** to **Google Colab** (or **Both** if you also have a local environment).
4. Drop a capture into **Jobs**, save it, and choose **Queue**. NAM-BOT requests a GPU, uploads the audio, trains, downloads the model, and releases the GPU.

Keep NAM-BOT open and your computer awake and online until the run finishes. Free accounts work, though Google controls GPU availability and can end a free session mid-run (NAM-BOT waits, retries, and resumes from the last copied checkpoint when it can). Paid plans spend compute units while a GPU is assigned. Recordings are uploaded only to the Colab machine on your own Google account, never to a NAM-BOT server. See the [Colab guide](./docs/colab-training.md) for costs, privacy, and limits.

### This computer (Windows and macOS)

Local training uses a separate Conda environment with PyTorch and NAM (`neural-amp-modeler` 0.13.0 or newer for A2). Installing the desktop app does not install Python or PyTorch.

| Platform | Download | Setup instructions |
| --- | --- | --- |
| Windows 10 / 11 (x64) | Windows installer (`Win64.exe`) | [NVIDIA CUDA](./docs/setup-guide.md#nvidia-cuda-windows) · [AMD ROCm (supported Win 11 GPUs)](./docs/setup-guide.md#amd-rocm-windows) · [CPU](./docs/setup-guide.md#standard--cpu-windows) |
| Mac (Apple Silicon) | macOS `arm64.dmg` | [Apple Silicon (MPS)](./docs/setup-guide.md#apple-silicon) |
| Mac (Intel) | macOS `x64.dmg` | [Intel Mac compatibility](./docs/setup-guide.md#intel-mac-compatibility) |

*macOS builds are unsigned. If macOS blocks the first launch, follow [Apple's instructions for opening an app from an unidentified developer](https://support.apple.com/en-us/102445).*

- **Already have NAM working in Conda?** Open **Settings** (NAM-BOT checks for `conda` on `PATH` and an environment named `nam` by default, or point it to your environment name or folder path), then run **Diagnostics → Re-check All**.
- **Starting from scratch?** Follow the in-app **Setup Guide** or [docs/setup-guide.md](./docs/setup-guide.md) to install Miniconda, PyTorch, and `neural-amp-modeler`, then verify in **Diagnostics**.

## Jobs and queueing

Record the dry signal and re-amped output in your audio setup (NAM-BOT can save the bundled NAM V3 training signal to disk from the job editor). Drop one capture into **Jobs** to open the editor, or drop multiple files to create a batch from a shared recipe.

**Auto-align** measures capture latency for recognized NAM training signals, and **Auto convergence** (**Fast**, **Balanced**, or **Obsessive**) finishes when validation error stops improving within the epoch cap. **Fixed epochs** is also available when you want an exact run length.

![Creating an A2 Ultra 20 job, reviewing packed tiers, enabling training reports, and saving to drafts](./docs/screenshots/new-job.gif)

Expand an active card in **Jobs** to view logarithmic ESR curves for every submodel alongside convergence progress, checkpoints, and live trainer logs. **Save Snapshot** exports the best validated weights so far so you can test them in the [Neural Amp Modeler plugin](https://github.com/sdatkinson/NeuralAmpModelerPlugin) while training continues; **Stop → Save & stop** exports the best model and ends the run early.

![NAM-BOT Jobs showing a five-tier A2 Ultra 20 run on Google Colab with ESR curves and a saved snapshot](./docs/screenshots/jobs.png)

## Presets and packed models

An A2 packed `.nam` trains multiple submodel sizes together in one run so you can compare ESR and playback CPU cost across tiers. Start with the built-in presets, duplicate one with **Customize**, or build your own wider networks. On packs with three or more tiers, each job lets you train all tiers or a selected subset.

| Built-in A2 preset | Packed channel counts | Default stopping |
| --- | --- | --- |
| **A2 Standard** | 3, 8 | Auto convergence (Balanced, 2,000 cap) |
| **A2 Heavy 12** | 3, 8, 12 | Auto convergence (Balanced, 2,000 cap) |
| **A2 Ultra 20** | 3, 8, 12, 16, 20 | Auto convergence (Obsessive, 2,000 cap) |

Use **Export** and **Import Preset** to share recipes with other NAM-BOT users. Creator name and URL travel with the preset file, while audio paths and output folders stay local. See the [Presets guide](./docs/presets-system.md) for custom packs, rough playback CPU estimates, and expert JSON overrides.

![NAM-BOT Presets library showing an expanded custom four-tier A2 preset with creator attribution above built-in A2 packs](./docs/screenshots/presets.png)

## Training reports

Enable **PNG image** or **Interactive HTML** under **Model output → Training reports** (or choose **Save Report** on a finished job) to export a summary alongside your `.nam` file. Reports record saved-checkpoint ESR and curve history while leaving out local folder paths, terminal logs, and job notes. HTML reports work offline.

<p align="center">
  <img src="./docs/screenshots/training-report.png" alt="NAM-BOT PNG training report for Diezel VH4 Ch3 Tight using A2 Heavy 12 with auto-stopped convergence and three ESR curves" width="820" />
</p>

## Diagnostics

If local setup fails or a GPU is missing, open **Diagnostics**. It checks **Backend**, **Accelerator**, **Training Launch**, and **NAM Version**, prioritizes what needs attention, and provides repair commands (plus **Copy AI Prompt** and **Copy Raw JSON** exports under **Advanced details**).

NAM-BOT blocks the compromised PyTorch Lightning versions `2.6.2` and `2.6.3` before importing them. If either is installed in your environment, follow the [Lightning security advisory](https://github.com/Lightning-AI/pytorch-lightning/security/advisories/GHSA-w37p-236h-pfx3) and the [repair steps in the Setup Guide](./docs/setup-guide.md#lightning-security-block).

## User guides

| I want to | Read |
| --- | --- |
| Install NAM locally and connect my GPU or CPU | [Setup Guide](./docs/setup-guide.md) |
| Train on a Google Colab GPU (costs, privacy, retries) | [Google Colab](./docs/colab-training.md) |
| Build batches, manage the queue, or use snapshots and reports | [Jobs](./docs/jobs-system.md) |
| Customize packed tiers, edit JSON overrides, or share recipes | [Presets](./docs/presets-system.md) |
| View active runs and lifetime training totals | [Dashboard](./docs/dashboard.md) |
| Change folders, author info, defaults, or notifications | [Settings](./docs/settings.md) |
| Fix a Conda, GPU, or training-launch problem | [Diagnostics](./docs/diagnostics.md) |

Release highlights are in [What's New](./WHATS_NEW.md) and the full history is in [CHANGELOG.md](./CHANGELOG.md).

## Why I built this

I got pulled into Neural Amp Modeler through the kind of open-source rabbit hole that sticks with you: public repos, a command-line workflow, learning by doing, and a generous community willing to help.

These days I often use Tone 3000 because it is fast, polished, and sounds great. Still, I missed the DIY experimentation side of NAM, especially pushing into bigger or weirder training setups just to see what happens.

NAM-BOT came out of that feeling. I wanted training your own captures to feel approachable while keeping room to tinker, whether you already know your way around Python and Conda or just want to sign into Colab and start capturing amps.

The station log leaves a few frequencies unlisted. They tend to carry further after hours.

## Run from source

NAM-BOT is built with Electron, React, and TypeScript. You will need Node.js 22.12 or later (22.x series) and npm:

```bash
git clone https://github.com/daveotero/nam-bot.git
cd nam-bot
npm ci
npm run dev
```

`npm ci` installs the locked dependencies and `npm run dev` starts the Electron app with hot reload. Local training still uses the Conda environment configured in Settings. Google sign-in requires an OAuth client that source checkouts do not include; see the [Colab guide](./docs/colab-training.md#sign-in).

| Command | Purpose |
| --- | --- |
| `npm run check` | Type-check app and tests, run Vitest and release checks, then build all targets |
| `npm run build` | Compile main process, preload, and renderer into `out/` |
| `npm run preview` | Launch the production build locally |
| `npm run package:win` | Build and package the Windows installer into `release/` |
| `npm run package:mac` | Build and package the macOS DMGs and verify the bundled training-launch helper |

Contributor docs cover [macOS support](./docs/macos-support.md), the [desktop shell](./docs/desktop-shell.md), the [UI style guide](./docs/ui-style-guide.md), and the [release workflow](./docs/release-workflow.md).

## License

MIT. See [LICENSE.md](./LICENSE.md).

<sub>Screenshots show example capture names, paths, and a simulated Google account with generated training curves.</sub>
