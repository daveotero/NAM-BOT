# Colab limits and policy

What Google's own pages say about the parts of Colab this feature depends on, and what that means for NAM-BOT. All pages were read on 2026-12-10. Re-read them before a release: Google states that limits change.

Quotes are verbatim from the linked page. **Confirmed** means Google says it. **Interpretation** means it is our reading. Measurements from our own tests are in the [spike notes](colab-remote-training-spike.md) and are not Google statements.

## Summary

1. Google offers an official API for managing Colab runtimes from other software, announced on 2026-11-16 as available to all users. Using it is not by itself a workaround.
2. The Colab FAQ still bans some uses of free runtimes, including "bypassing the notebook UI to interact primarily via a web UI", and says free users "should not rely on execution to continue in the background". Google does not say how either sentence applies to its own API. **This is unresolved, and it is the largest risk of the feature for free users.**
3. Google publishes no idle timeout, no cooldown length, no concurrent-runtime count and no GPU prices per hour.
4. The OAuth project is in production with verified branding, a homepage and a privacy policy (2026-12-23); see [what remains](#what-remains-before-a-public-release). The project owner reports (2026-12-10) that the `colaboratory` scope is listed as non-sensitive, so no verification is needed.

## Using Colab without the notebook

### The API and its intended use (confirmed)

| Statement | Source |
| --- | --- |
| "Today, we're announcing the Google Colab API and hosted MCP endpoint! It enables developers and agents alike to programmatically provision, manage and execute code on Google Colab runtimes." | [Google Colab blog, 2026-11-16](https://medium.com/google-colab/the-google-colab-api-and-mcp-endpoint-for-developers-and-agents-65cfef497056) |
| "the API and MCP endpoint provide standardized, headless interfaces to Colab's compute infrastructure." | same |
| "The Colab API is built to serve as the foundation for headless Colab integrations." | same |
| "The Google Colab API and MCP endpoint are available to all users." | same |
| "The API inherits all subscription benefits from the standard web interface" | same |
| "The Colab API lets you programmatically manage Colab runtimes." | [API reference](https://developers.google.com/colab/api/reference/rest) |
| "Clients should use the `connectionInfo` provided to connect to the runtime, and leverage the standard Jupyter REST API and/or client library to interact with the runtime." | [Runtime resource](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes) |
| "A requests-per-minute-per-project and a requests-per-minute-per-user quota are enforced on this API." | [runtimes.create](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/create) |
| "Avoid deleting runtimes unless necessary. Reuse runtimes for efficiency." | [runtimes.delete](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/delete) |

The scopes are `https://www.googleapis.com/auth/colaboratory` ("Read, write, and delete your Colab resources") and `.../colaboratory.readonly` ([discovery document](https://colaboratory.googleapis.com/$discovery/rest?version=v1beta)). The API surface NAM-BOT uses is `v1beta`.

The announcement does not mention free-tier restrictions, and does not say that API use is exempt from them.

### What free runtimes may not be used for (confirmed)

From the [Colab FAQ](https://research.google.com/colaboratory/faq.html):

> In addition to these restrictions, and in order to provide access to students and under-resourced groups around the world, Colab prioritizes users who are actively programming in a notebook. The following are disallowed from managed Colab runtimes running free of charge, without a positive Colab compute unit balance, and may be terminated at any time without warning:
> - remote control such as SSH shells, remote desktops
> - bypassing the notebook UI to interact primarily via a web UI
> - chess training
> - running distributed computing workers

> You can remove these types of restrictions by purchasing one of our paid plans here and maintaining a positive compute unit balance. You may find not all runtimes that match the descriptions are terminated; we attempt to support as much as we can within reason to benefit the global community.

Banned on **every** tier, same page:

> file hosting, media serving, or other web service offerings not related to interactive compute with Colab; downloading torrents or engaging in peer-to-peer file-sharing; connecting to remote proxies; mining cryptocurrency; running denial-of-service attacks; password cracking; using multiple accounts to work around access or resource usage restrictions; creating deepfakes; employing techniques such as containerization to circumvent anti-abuse policies

The [Colab Additional Terms](https://research.google.com/colaboratory/tos_v6.html) (last modified 2026-08-13) make the FAQ binding: "Our FAQ contains general information about Colab, including restricted activities, resource limits and supported browsers. You agree to those policies and usage limitations." They add that you may not "share access to your account or use someone else's account to access Colab", "access Colab other than as authorized by Google", or "sell, rent, or otherwise provide direct or indirect access to Colab to any third party."

### Consequences Google states (confirmed)

| Consequence | Source |
| --- | --- |
| Restricted use of free runtimes "may be terminated at any time without warning" | [FAQ](https://research.google.com/colaboratory/faq.html) |
| "Google may suspend or terminate your access to the services or delete your Google Account if ... you materially or repeatedly breach these terms, service-specific additional terms, or policies" | [Google Terms of Service](https://policies.google.com/terms), effective 2026-07-30 |
| "Google may suspend access to the APIs by you or your API Client without notice if we reasonably believe that you are in violation of the Terms." | [Google APIs Terms](https://developers.google.com/terms), 3.a |
| "You agree to, and will not attempt to circumvent, such limitations documented with each API." | [Google APIs Terms](https://developers.google.com/terms), 2.d |

Colab can also block an account from runtimes altogether. [Google's VS Code extension](https://github.com/googlecolab/colab-vscode/blob/main/src/colab/client/v2/index.ts) handles the runtime-creation error reason `DENYLISTED` with this message:

> This account has been blocked from accessing Colab servers due to suspected abusive activity. This does not impact access to other Google products. Review the [usage limitations](https://research.google.com/colaboratory/faq.html#limitations-and-restrictions).

The same file handles the reasons `TOO_MANY_ACTIVE_RUNTIMES` and `QUOTA_EXCEEDED_USAGE_TIME`. We found no published criteria for a block, how long it lasts or how to appeal it. We did not research reports of accounts being blocked.

## Keeping a runtime alive

### What Google says (confirmed)

| Statement | Source |
| --- | --- |
| "Colab prioritizes interactive compute. Runtimes will time out if you are idle." | [FAQ](https://research.google.com/colaboratory/faq.html) |
| "Virtual machines are deleted when idle for a while, and have a maximum lifetime enforced by the Colab service." | [FAQ](https://research.google.com/colaboratory/faq.html) |
| "Users without a paid subscription should not rely on execution to continue in the background; execution will be interrupted when user interaction ceases, and the VM will be deleted soon after that." | [Pricing page](https://colab.research.google.com/signup) |
| "Colab Pro+ supports continuous code execution for up to 24 hours if you have sufficient compute units. Idle timeouts only apply if code execution terminates." | [FAQ](https://research.google.com/colaboratory/faq.html) |
| "Consider closing your Colab tabs when you are done with your work, and avoid opting for GPUs or extra memory when it is not needed for your work." | [FAQ](https://research.google.com/colaboratory/faq.html) |

Google's own clients:

- The official [Colab CLI](https://github.com/googlecolab/google-colab-cli/blob/main/docs/01_session_management.md) removed its keep-alive process on 2026-09-25: "VM liveness is automatically maintained by the Colab backend based on active kernel executions and interactions. The CLI runs no keep-alive daemon."
- A [source comment in Google's VS Code extension](https://github.com/googlecolab/colab-vscode/blob/main/src/jupyter/storage.ts) says an assigned server "is ephemeral: an idle one is reclaimed within ~30 minutes and none outlive 24 hours". A code comment is not a published limit.

- Google's VS Code extension [removed its keep-alive](https://github.com/googlecolab/colab-vscode/pull/718) on 2026-09-25 as "effectively a no-op now" after a server-side change.

Two replies on Google's issue tracker bear on this. Both are from the account `cperry-goog`, which we take to be Google staff from the name only, and both predate the API:

- To a Colab Pro user running an auto-clicker (2024-07-25): "You are attempting to circumvent our checks on interactivity - we support background execution for Pro+ users only." ([comment](https://github.com/googlecolab/colabtools/issues/4715#issuecomment-2250924149))
- On terminal use (2023-05-04): "we do not consider terminal execution interactive notebook compute" ([comment](https://github.com/googlecolab/colabtools/issues/3626#issuecomment-1535061092))

We found no sentence in the FAQ, terms or API documentation that permits or forbids keeping an idle runtime attached.

## Limits

| Limit | Free | Pro | Pro+ | Pay As You Go | Source |
| --- | --- | --- | --- | --- | --- |
| Maximum runtime | At most 12 h | "increased compute availability"; no number | Up to 24 h continuous execution | "increased compute availability"; no number | [FAQ](https://research.google.com/colaboratory/faq.html) |
| Idle timeout | Not published | Not published | Applies only after execution stops | Not published | [FAQ](https://research.google.com/colaboratory/faq.html) |
| Execution with no user present | Do not rely on it | "extended execution times ... based on availability" | Background execution up to 24 h | Not listed | [Pricing](https://colab.research.google.com/signup) |
| GPU | T4, "subject to quota restrictions and availability" | Faster GPUs, subject to availability | Premium GPUs, subject to availability | Faster GPUs | [Pro notebook](https://colab.research.google.com/notebooks/pro.ipynb) |
| Compute units | None | 100 a month, $9.99 a month | 600 a month, $49.99 a month | $9.99 per 100, $49.99 per 500 | [Pricing](https://colab.research.google.com/signup), US prices, signed out |
| Unit expiry | n/a | 90 days | 90 days | 90 days | [Pricing](https://colab.research.google.com/signup) |
| High-memory machines | No | Yes, subject to availability | Yes | Unclear | [FAQ](https://research.google.com/colaboratory/faq.html) |
| Concurrent runtimes | Not published | Not published | Not published | Not published | [MCP reference](https://developers.google.com/colab/api/reference/mcp) confirms a cap exists |

Decisive sentences:

- Maximum runtime: "In the version of Colab that is free of charge notebooks can run for at most 12 hours, depending on availability and your usage patterns."
- Limits in general: "overall usage limits as well as idle timeout periods, maximum VM lifetime, GPU types available, and other factors vary over time. Colab does not publish these limits, in part because they can vary over time." ([FAQ](https://research.google.com/colaboratory/faq.html))
- Free GPUs: "there is very limited access to GPUs. Usage limits are much lower than they are in paid versions of Colab." ([Pricing](https://colab.research.google.com/signup))
- Running out of units: "Paid users whose compute unit balance is exhausted will revert to the free-of-charge tier policies and restrictions until the balance is increased." ([FAQ](https://research.google.com/colaboratory/faq.html))

Google AI plans also carry Colab units since 2026-09-22: AI Plus 50 a month, AI Pro 200, AI Ultra 1,000 or 2,000, with background execution on Ultra ([Google blog](https://developers.googleblog.com/en/colab-is-now-part-of-your-google-ai-plan/), [plan comparison](https://one.google.com/about/google-ai-plans/)). They are "not included during a free trial" ([FAQ](https://research.google.com/colaboratory/faq.html)).

A pinned [maintainer notice in Google's colabtools repository](https://github.com/googlecolab/colabtools/issues/6377), dated 2026-12-02, says: "Compute capacity is limited and subject to ongoing constraints ... access is not guaranteed on any tier".

### Refusals and retries (confirmed)

The [MCP reference](https://developers.google.com/colab/api/reference/mcp), which describes the same service, says of runtime creation: "FAILED_PRECONDITION means the user can't get this runtime now, for example because there's no capacity for the accelerator, their usage quota is used up, or they have too many active runtimes. Try another eligible spec, reuse a runtime, or retry later. On RESOURCE_EXHAUSTED (rate limit), nothing was created; retry with exponential backoff."

It also says: "Delete a runtime only when the user asks, or to free up one you created when `create_runtime` fails because the user has too many active runtimes."

Google gives no retry interval and no cooldown length. In our tests, about six create/delete cycles in a few minutes on a free account caused a refusal that lasted about 40 minutes, and retrying every 15 minutes worked.

## Google sign-in for a public desktop app

### Publishing status (confirmed)

- Testing mode: "Authorizations by a test user will expire seven days from the time of consent. If your OAuth client requests an `offline` access type and receives a refresh token, that token will also expire." The only exception is name, email and profile scopes. Testing mode is also "limited to up to 100 test users". ([Manage App Audience](https://support.google.com/cloud/answer/15549945))
- In production, refresh tokens still end if unused for six months, if the user revokes access, if a Workspace administrator blocks the service, or when more than 100 tokens exist for one account and client ([OAuth 2.0](https://developers.google.com/identity/protocols/oauth2#expiration)).
- "OAuth 2.0 clients that have been inactive for six months are automatically deleted." ([OAuth clients](https://support.google.com/cloud/answer/15549257))

### Is verification needed? (no)

**Reported by the project owner on 2026-12-10:** the Google Cloud project lists the `colaboratory` scope as **non-sensitive**. No public Google page states the classification, so check the console again before a release.

For non-sensitive scopes Google says verification is not mandatory; brand verification is needed only to show the app name and logo on the consent screen ([verification help](https://support.google.com/cloud/answer/13463073)). Brand verification needs a home page on a domain you own and have verified, with a privacy policy on the same domain ([brand verification](https://support.google.com/cloud/answer/13464321)).

### What remains before a public release

Checked in Google Cloud Console on 2026-12-23. The project is in production and holds one desktop client.

Done:

- **Contacts.** The public user support email and the developer contact are both `nambot@daveotero.com`. It is its own Google account and a second owner of the project. Google offers the support address only to the account it belongs to, so sign in as that account to change it.
- **Homepage and privacy policy.** Live at `nambot.daveotero.com` and set on the Branding page. Cloudflare Pages publishes [`site/`](../site) from `main`. Keep the policy in step with [what NAM-BOT uploads and stores](colab-training.md#privacy).
- **Scopes.** `colaboratory`, `openid` and `email` are listed, all non-sensitive.
- **Build secrets.** `MAIN_VITE_COLAB_OAUTH_CLIENT_ID` and `MAIN_VITE_COLAB_OAUTH_CLIENT_SECRET` are set in the GitHub repository (2026-12-21). A build without them has no Colab.

- **Publishing.** Moved to production on 2026-12-23, so any Google account can sign in and the 7-day sign-in limit for test users no longer applies.
- **Brand verification.** Google verified the branding on 2026-12-23. Changing the name, links or logo may need it again ([branding](https://support.google.com/cloud/answer/15549049)).

Remaining:

1. **Sign in with an account that was never a test user**, using a build from GitHub, and run a short Colab job.

### Shipping the client ID and secret

Google's pages disagree, and none reconciles them for open-source desktop apps.

- "The process results in a client ID and, in some cases, a client secret, which you embed in the source code of your application. (In this context, the client secret is obviously not treated as a secret.)" ([Installed apps](https://developers.google.com/identity/protocols/oauth2#installed))
- "Developer credentials may not be embedded in open source projects." ([APIs Terms](https://developers.google.com/terms), 4.b)
- "You must never commit client credentials into publicly available code repositories." ([OAuth policies](https://developers.google.com/identity/protocols/oauth2/policies))

NAM-BOT keeps the client out of the repository and adds it at build time, so the shipped app contains it. Google's VS Code extension does the same.

Other requirements that apply: sign-in must open in the system browser, not an embedded window; tokens must be stored encrypted ([OAuth policies](https://developers.google.com/identity/protocols/oauth2/policies)); the loopback redirect remains supported for desktop clients ([native apps](https://developers.google.com/identity/protocols/oauth2/native-app)).

## What this means for NAM-BOT

### Confirmed

- Managing runtimes and running code through the API is a documented, supported use.
- Free runtimes carry restrictions that paid runtimes with units do not, and Google tells free users not to rely on unattended execution.
- No limit NAM-BOT could plan around is published except the 12-hour and 24-hour maximums.
- NAM-BOT cannot read the compute-unit balance: the public API returns only the tier.
- A paid account whose units run out is treated as free.

### Interpretation

- Training from a desktop app is probably outside the literal wording of the free-tier list: it is not SSH, a remote desktop or a web UI. It is still headless and often unattended, which the stated priority ("users who are actively programming in a notebook") does not favour. Treat free-tier termination as expected behaviour, not as a bug.
- Attaching the kernel connection to a running job is ordinary Jupyter client behaviour. Holding an **idle** GPU warm, or running filler code so a runtime looks busy, is much harder to defend. The second would resemble circumventing a limit and should never be built.
- Waiting and retrying is what Google's reference recommends. Retrying quickly, or creating and deleting runtimes in a loop, is not.

### Design rules this supports

| Behaviour | Recommendation |
| --- | --- |
| Queue waiting | Retry no sooner than 15 minutes after a refusal, back off on rate limits, never run two creations at once. Waiting without a limit is acceptable at that pace. |
| Keep-warm | Decided by the project owner (2026-12-10): free and unknown plans release the GPU as soon as the queue is empty, whatever the setting says; paid plans keep it for the set minutes (default 10). |
| Keep-alive | Only the connection a real job needs. No filler code, no simulated activity, no pings to a `colab.research.google.com` endpoint. |
| Runtimes | Reuse one runtime for back-to-back jobs. Delete only runtimes NAM-BOT created. |
| Accounts | One Google account at a time. No account switching to get around a refusal. |
| Consent | Decided: free accounts see a one-time notice before their first Colab job is queued. It says Google limits free GPUs, may stop a run without warning and prioritizes people working in notebooks. |
| Wording | Never promise free training or that a run will finish. |

## Design risks, worst first

1. **Google restricts a user's Colab access or account.** The FAQ is binding, free-tier headless use is not explicitly permitted, Colab has an account-level block for "suspected abusive activity", and Google's general terms allow suspension for material or repeated breach. Likelihood unknown; we found no statement that API-driven training triggers it. Our judgement is that keep-warm, long unattended queues and fast retries raise the exposure. On `DENYLISTED`, NAM-BOT should stop retrying at once and tell the user.
2. **Google decides NAM-BOT breaches the API terms.** Access can be suspended without notice for the shared OAuth client, which would stop the feature for every user at once.
3. **Free runtimes are reclaimed during training.** Google tells free users not to rely on unattended execution. Without checkpoint recovery a user loses the whole run. Our tests ran 2 h 35 min with the connection attached; that is one observation, not a guarantee.
4. **Paid users lose compute units unnoticed.** An idle or orphaned runtime (crash, sleep, lost network, quit without release) is expected to keep consuming units, and NAM-BOT cannot read the balance. We did not confirm idle billing from an official sentence.
5. **Sign-in stops working** if the project is moved back to Testing: every user would have to sign in again after 7 days, and only listed test users could sign in. A build without the two build secrets has no Colab at all. Verification is not a blocker: the project owner reports (2026-12-10) that the scope is non-sensitive.
6. **Free users cannot get a GPU for hours.** Cooldowns are unpublished and capacity was reported constrained in December 2026. Without a clear status and a local fallback the app looks stuck.
7. **The API changes.** It is `v1beta`, less than a month old when this was written, and the Jupyter behaviour NAM-BOT relies on is not specified in detail.

## Not confirmed

- Any idle timeout. The often quoted 90 minutes appears in no Google page we read.
- How long a usage-limit refusal lasts.
- Compute units per hour for any GPU (our readings: T4 1.32, L4 2.73).
- The maximum concurrent runtimes.
- Whether the free-tier restrictions apply to API use.
- Whether idle runtimes consume compute units.
- A public Google statement of the `colaboratory` scope's classification. We rely on the project owner's console reading (2026-12-10).
- Whether any allowlist still limits third-party clients. A [planning document in Google's CLI repository](https://github.com/googlecolab/google-colab-cli/blob/main/docs/public_api_migration_plan.md) mentions one; it looks older than the public launch. Check with a project that has never used the API.
