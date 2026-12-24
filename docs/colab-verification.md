# Colab verification record

What has been tried against Google's real service, and what has only been simulated. User instructions are in [Train on Google Colab](colab-training.md). Measurements from the first feasibility work are in the [spike notes](colab-remote-training-spike.md).

These are single observations, not guarantees.

## Full-length runs in the app

Run from the Windows app on 2026-12-21 with a paid account, using the A2 Heavy 12 preset and Balanced auto convergence. Every run stopped by itself at convergence, downloaded its model, and finished without a reconnect or restart.

| Device | Epochs | Time |
| --- | --- | --- |
| Colab T4 | 663 | 3 h 33 min |
| Colab L4 | 610 | 1 h 49 min |
| Colab A100 | 615 | 43 min |
| Local RTX 3060, started beside the L4 run | 555 | 1 h 23 min |
| Local RTX 3060, overlapping the A100 run | 638 | 1 h 36 min |

The two local runs overlapped Colab runs from the same queue, which exercises **Both** with real hardware.

## Engine tests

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

## A second Colab GPU

The queue can run two Colab jobs on separate GPUs, but the option is switched off in `src/shared/colab-features.ts` and does not appear in Settings. Google declined all three live requests for a second GPU with `runtimes-in-use` (twice beside an A100 and once beside an L4). In each case the first GPU carried on. Two jobs at once have only run in simulation. Verify it on a live account before turning the option on, then restore its documentation from commit `f96e45c`.

## Not yet verified

- **macOS.** No live Colab run has been recorded on a Mac, including saving the sign-in in the Keychain from an unsigned app.
- **Google's session time limits.** The longest run was about 3.5 hours.
- **A GPU Google takes back by itself.** The tests deleted the GPU themselves. Google's own reclaim may look different.
- **Which model is chosen as best after a resumed run.** The model came from the epochs after the resume. Whether earlier, better epochs were still considered was not checked.
- **Other refusals**: waiting for a GPU, the rate limit, and the account block. These are handled from Google's documentation and the reason names in Google's VS Code extension.
- **Billing after release.** NAM-BOT cannot read the unit balance, and whether Google bills a GPU in the minute or so after it is deleted is not known.
