# Colab remote training (spike)

Status: the spike has been built into the app; see [Train on Google Colab](colab-training.md) for how the feature works now. The measurements below are from the December 2026 spike.

## What it does

NAM-BOT signs in to the user's own Google account, rents a Colab GPU runtime through the Colab REST API, runs the same training launcher it uses locally, streams the output back, downloads the results and deletes the runtime. The user never opens Colab or a notebook.

| Step | Module | How |
| --- | --- | --- |
| Sign-in | `oauth.ts` | Desktop OAuth client, loopback redirect on `127.0.0.1:<random port>`, PKCE (S256), scope `https://www.googleapis.com/auth/colaboratory`, `access_type=offline` |
| Runtime | `colab-api.ts` | `v1beta` `runtimespecs.list` → cheapest eligible GPU (T4 standard first) → `runtimes.create` with our own `runtimeId` and a UUID `requestId` → poll `v1` `operations.get` → `runtimes.delete?allowMissing=true` |
| Files | `jupyter-transport.ts` | Jupyter contents API through `connectionInfo.url` with header `X-Colab-Runtime-Proxy-Token`; uploads in 16 MB base64 chunks (`chunk: 1, 2, … -1`), downloads from `/files/<path>` with `Range` support |
| Execution | `jupyter-transport.ts`, `websocket-client.ts` | `POST /api/kernels` (no kernelspec name), then `/api/kernels/<id>/channels` websocket with legacy JSON frames |
| Training | `session-engine.ts`, `remote-cells.ts`, `remote-scripts.ts` (the spike's `remote-trainer.ts` was replaced by the session engine) | `resolveJobConfigs` with remote paths, `buildTrainingMetricsScript()` uploaded as `train-with-metrics.py`, run in one busy kernel cell that tees output to `train.log` and writes `exit-code.txt` |

## Measured (2026-12-09, default A2 preset, 200 epochs, 27 MB capture pair)

| | Pro account (Google AI Plus) | Free account |
| --- | --- | --- |
| Tier from `getSubscription` | `SUBSCRIPTION_TIER_PRO` | `SUBSCRIPTION_TIER_FREE` |
| Eligible GPUs | T4 (std, high-mem), L4, G4, A100 (std, high-mem) | T4 standard only |
| Runtime ready | 3.3 s to assign, 0.7 s to Jupyter | 3.3 s, 0.7 s |
| Install NAM 0.13.0 | 4 s (torch 2.14.1+cu130 is preinstalled) | 4 s |
| Training on T4 | 25.8 min, about 7.7 s per epoch | 25.8 min |
| Survived with no Colab tab | yes | yes |
| Cost | about 0.59 compute units (1.32 CU/h) | no units |

## GPU benchmark (2026-12-09/10, same job, Pro account)

| GPU | Training (min) | Median s/epoch | Rate (CU/h) | CU per run | GPU busy % | Best ESR (channels_3 / channels_8) |
| --- | --- | --- | --- | --- | --- | --- |
| T4 | 25.8 | 7.55 | 1.32 | 0.59 | 98 | 0.029-0.037 / 0.010-0.011 |
| L4 | 12.7 | 3.53 | 2.73 | 0.61 | 73 | 0.033 / 0.013 |
| A100 40 GB | 12.1 | 3.53 | not read | not read | 95 (memory controller 12%) | 0.033 / 0.011 |

- A100 is no faster than L4: the model (22.8 K parameters, batch 16) issues long chains of tiny kernels, so the GPU is busy but nearly idle per kernel (about 150 W of 400 W, 1.3 GB of 40 GB).
- L4, G4 and A100 were often refused for capacity (`generic::resource_exhausted … NO_RUNTIMES`) while T4 assigned in seconds. G4 and H100 are reportedly Pro+ only even when `runtimespecs.list` shows them.

## Where the epoch time goes (T4, 20-epoch variants on one runtime)

| Variant | Median s/epoch | Effect |
| --- | --- | --- |
| NAM-BOT launcher (baseline) | 7.2-7.6 | - |
| Stock `nam-full`, no NAM-BOT callbacks | same it/s (9.0) | none: the ESR/convergence/control hooks cost nothing measurable |
| MRSTFT loss off | 7.6 | none |
| Progress bar off | 7.5 | none |
| Only the "Full" (channels_8) submodel | 4.8 | packed A2 costs about 1.5x a single A2 Full model |
| `Trainer(benchmark=True)` (cuDNN tuning) | 6.7 | about 7-8% faster, same results |
| Batch 64 (changes training) | 6.65 | on T4 the same time per epoch: T4 is throughput-bound |

The published 0.65 s/epoch (DrChrisLevy/neural-amp-modeler PR #1) is a single A2 Full model on an RTX PRO 6000 (1.08 s on H100). Packing explains about 1.5x; the rest is hardware and launch latency (their studio trainer adds cuDNN tuning and CUDA graphs for another 17-23%).

## Free tier (one runtime, back-to-back)

- With a client websocket attached for the whole run, one free T4 runtime trained 6 full A2 runs back to back (2 h 35 min, about 25.8 min each, no disconnects), and a new GPU could be assigned right afterwards.
- Without it (output followed over HTTP after the server dropped the websocket), Colab reclaimed the free runtime about 10 minutes later, at epoch 152 of the first run. NAM-BOT must keep a kernel websocket attached and reconnect it after drops (`holdConnection`).

## Rules learned the hard way

- **The websocket message header `session` must equal the channel URL's `session_id`.** If they differ, the runtime's Jupyter server stops sending the shell `execute_reply`, drops the TCP connection when the cell finishes and answers HTTP 500 for about 10 seconds. Later connections to that kernel get 404 until it recovers.
- Node's built-in `WebSocket` (undici) accepts a `headers` option, but on Colab it failed with an internal `TypeError` (close 1006). The spike uses a small RFC 6455 client over an `https` upgrade instead (`websocket-client.ts`), which also works in Electron's main process.
- Free-tier GPU assignment has a quota. About six create/delete cycles in a few minutes produced `CreateAssignment: assign quota exhausted … (NO_RUNTIMES)`, which lasted roughly 40 minutes. NAM-BOT should reuse a runtime within a session, retry creation slowly (15 minutes apart worked) and tell the user why it is waiting.
- `getSubscription` returns only the tier. Neither the REST API nor the `colaboratory` scope exposes the compute-unit balance: `colab.research.google.com/tun/m/ccu-info` returns 401 for that token, though it works with a browser session.
- Keep the kernel busy for the whole run. Colab reclaims runtimes whose kernel stays idle; the training runs inside one cell, not as a detached process.
- Testing-mode OAuth refresh tokens expire after 7 days; the app must be published before release.

## The spike tool was removed

The measurements above were taken with a command-line tool (`spike-cli.ts`, built by `npm run colab:spike:build`) that signed in, trained and benchmarked from a terminal. It was removed on 2026-12-12, after the feature was built into the app, together with what only it used: the benchmark helpers, the spike's one-job trainer and its plain-text token file store. The app stores its sign-in encrypted and has no such tool.

To check the engine against real Colab now, use the live check in `src/main/colab/testing/live-check.ts`. Its header says how to build and run it. It takes the OAuth client file and a saved sign-in from environment variables, never opens a browser sign-in, and uses a real account's Colab allowance on every run. What it confirmed is listed in [Train on Google Colab](colab-training.md#verified-against-real-colab).
