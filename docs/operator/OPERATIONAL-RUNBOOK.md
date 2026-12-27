# Operational runbook

Procedures for the deployed stack: Google Cloud project `qsb-app` in `europe-west2`, serving `https://qsbvault.app` ([terraform/README.md](../../terraform/README.md)). Operator commands run as one of `operator_members`, with your own Google account (see [Operator session](#operator-session)); project-owner steps stay with the project owners ([ops/github-gcp](../../ops/github-gcp/README.md#what-stays-with-project-owners)). Nothing here authorizes a spend: every mainnet withdrawal still needs the user's approval of its exact transaction, amount and fee.

## Deploy-time mainnet and submit switches

Two Terraform variables, both `false` by default:
- `mainnet_enabled` sets `QSB_MAINNET_ENABLED` on **both** the API and the coordinator. Only the exact string `"true"` enables mainnet funding, job creation and resume. The reconcile CLI also reads this variable and needs the deployed value set explicitly (see below).
- `exact_submit_enabled` sets `QSB_EXACT_SUBMIT_ENABLED`. Every miner submission needs both switches: relaying a signed deposit (`/fund/submit`, `/fund/resubmit`, and the manual-export bytes from `/fund/signed`) and submitting a withdrawal, which also needs the exact-spend, offline Core and approval checks ([EXACT-SUBMIT.md](EXACT-SUBMIT.md)). Otherwise these routes refuse with `submit_disabled`.

| mainnet_enabled | exact_submit_enabled | Result |
| --- | --- | --- |
| false | false | Mainnet funding, search and submission disabled |
| false | true | Mainnet operations and submission still disabled |
| true | false | Search and resume allowed; the signed withdrawal can be downloaded; nothing is sent to the miner, so neither deposits nor withdrawals can be submitted |
| true | true | Deposits can be relayed; a withdrawal is submitted only after explicit user approval and all exact-spend/Core/intent checks |

The browser reads the same setting through uncached `GET /api/config` (`operationsEnabled`, bound to `network`) and rechecks it before funding and search. Absent, malformed and cross-network config stays disabled. Default-off refusals write no jobs, start no workflows and contact no miner. Neither switch approves a transaction or resubmits uncertain work.

The source flags `release.mainnetEnabled` and `broadcastAuthorized` stay `false`: they are not the deployed switches, and `terraform/scripts/build.mjs` refuses a build where `release.mainnetEnabled` isn't `false`. Changing a switch changes only the services' environments, from the same clean committed build; no source edit or frontend rebuild is needed.

**Changing a switch** needs the user's explicit approval (`AGENTS.md`). Record the approved values in the private deployment record; never commit tfvars. Change them in the tfvars in the state bucket and deploy ([terraform/README.md](../../terraform/README.md#deploy-from-github)). After the apply, check the deploy run's summary, which shows both switches, and an uncached `GET /api/config`. The Git commit alone does not establish the deployed values.

**Turning mainnet off** blocks new funding, search and submission, and pauses non-terminal coordinator jobs with a deployment-disabled error. Provider IDs, uncertain intents, spend accounting and reservations stay intact, and already submitted GPU jobs are not cancelled. After enabling again, resume a paused job to poll its existing provider ID. Never reset an intent or submit a replacement because the switch was toggled.

## GPU capacity and spend

GPU work runs on one Runpod serverless endpoint, RTX 4090 only ([setup](../../terraform/README.md#runpod-endpoint)). `server/gpu-spend.json` is the bundled source of truth for its limits: `workersMax` 30 (GPUs one withdrawal may use at once; the schema allows 1–30), `workersMin` 0, `executionTimeoutMs` 420000 (one chunk's execution timeout; the schema allows at most 420000), `maxIdleSeconds` 5 (the most a worker may wait for another job before it scales down; the schema allows 1–60), `maxInitSeconds` 120 (the most a worker may take to start; the schema allows 60–600), `maxJobUsd` 100, `maxRaisedJobUsd` 300 (the most an [operator raise](#raise-a-withdrawals-gpu-cap) may set one withdrawal's cap to; the schema allows at most 300, and at least `maxJobUsd`) and `minUsdPerGpuHour` 0.5 (the lowest hourly price a withdrawal may freeze). Changing it needs a reviewed PR, then a build and deploy, and the endpoint changed to match.

**Workers granted by Runpod.** The account limit and the app's per-withdrawal ceiling (`workersMax`) are both 30. Set the production endpoint's `workers.max` to 8. The synthetic RTX 4090 benchmark reached only eight concurrent workers with both the endpoint and account limits set to 30. Keep the endpoint at eight pending Runpod support's explanation. A queued chunk holds its reservation while waiting for a worker.

### Endpoint check

Before every paid submission the coordinator reads the endpoint and Runpod's GPU catalog through Runpod's management API (`server/runpod.ts`) and submits nothing unless the endpoint:

- is a queue endpoint running exactly the deployment's `QSB_GRINDER_IMAGE`;
- runs one GPU per worker, and its GPU pools, less any excluded types, hold exactly one GPU type, `NVIDIA GeForce RTX 4090`;
- has minimum workers 0 and maximum workers between 1 and `workersMax`;
- has an idle timeout between 1 and `maxIdleSeconds` and a start-up (init) timeout between 1 and `maxInitSeconds` seconds, both set explicitly: an omitted idle timeout (as under request-count scaling) or a null start-up timeout is refused;
- has an execution timeout of exactly `executionTimeoutMs`;
- overrides nothing of the image: no container arguments, command, entrypoint or environment variables, no registry credential (the grinder image is public on GHCR) and no network volume or mount.

Otherwise the withdrawal pauses with "Compute provider configuration or GPU price unconfirmed; nothing was submitted" or "Solver contract or compute provider configuration unconfirmed; nothing was submitted", and its reservations are unchanged: correct the endpoint, then resume. The coordinator also submits nothing unless the deployment's `QSB_GRINDER_COMMIT` is the served release's grinder commit. One withdrawal runs as many chunks at once as the endpoint's maximum workers allows, never more than `workersMax`. Before sending, the coordinator checks the endpoint's health and claims capacity in a shared admission record (`SYSTEM#RUNPOD#`). The claim, the withdrawal's submission intent and reservation, and any owner charge commit in the same conditional write before the paid POST. Concurrent withdrawals cannot claim the same capacity even when Runpod has yet to report submitted work in its health snapshot. When no claim is available or another withdrawal wins the conditional write, the tick sends and reserves nothing for that chunk and waits 15 seconds. The claim is released after observing a terminal provider status or expires once the request can no longer run under its recorded TTL and execution policy. The spend reservation stays charged. A chunk can still wait if Runpod starts fewer workers than the endpoint allows. Reserve the endpoint for this coordinator and keep it at the documented capacity while work is in flight.

A tick reads the endpoint, the catalog and the endpoint's health once, all three at once, only when it has a chunk to send and a free slot, and that one reading serves the price check, the queue bound and every submission of the tick. If Runpod answers 429 (too many requests) to that reading, a status read or a cancellation, the tick starts no new paid work and retries after 15 seconds. A rate-limited cancellation also stops further cancellation calls for that tick and leaves the unresolved chunks to be polled again. A request Runpod doesn't answer is asked again too, for up to 20 minutes ([provider outages](#provider-outages)). Any other failure of the configuration reading, the health's included, pauses with "Compute provider configuration or GPU price unconfirmed", nothing submitted.

**Grinder image.** A withdrawal's first paid submission records the image it ran on (`grinderImage`), in the same write as its reservation and price. A later submission is made only while the endpoint runs that image; otherwise the withdrawal pauses with "GPU work ran on another grinder image than this deployment's" and nothing is submitted. Resume refuses this pause (409 `operator_review_required`): it needs operator review. Changing `QSB_GRINDER_IMAGE` therefore stops every withdrawal that started on the old image: let them finish first. The only exception is a paused withdrawal on which the old image produced nothing: no chunk left on the job and no GPU result recorded. An operator can move it to the deployment's image with [`scripts/repin-grinder-image.ts`](#re-pin-a-withdrawal-to-the-deployments-grinder-image), and its owner then resumes it. Each finished unit also reports the grinder binary's sha256; the first is recorded (`grinderSha256`), and a unit reporting another stops the tick for the operator.

Before settling a completed chunk, the coordinator compares the job pin with the deployed image and reads the endpoint's image. If the endpoint image cannot be confirmed, the tick defers credit and retries. This check also runs when the tick has no further submissions to make.

The image-change pause also records `grinderImageChanged` on the job, which the app never clears; only an operator [re-pin](#re-pin-a-withdrawal-to-the-deployments-grinder-image) does, once no chunk is left and no GPU result was recorded. Its chunks in flight are drained ([Draining a pause](#draining-a-pause)), and a chunk still queued when the image changed may have run on the new one. So a drained chunk's range is credited only when the withdrawal had already recorded a `grinderSha256` and the chunk reports the same; one reporting another stops the tick for the operator. While no binary was recorded, a drained chunk's empty range isn't credited and its binary isn't recorded, but its candidates are still CPU-checked. A refused candidate holds the entire chunk for review. Otherwise, an accepted hit is applied.

Every request carries `policy.executionTimeout` equal to `executionTimeoutMs` and `policy.ttl` of 30 minutes plus `executionTimeoutMs` (37 minutes): Runpod deletes the job that long after submission, whatever its state. The worker is told to stop grinding 60 seconds before the execution timeout (360 seconds for a round chunk); a pinning chunk grinds for the contract's 300 seconds.

### Spend cap

Each withdrawal may reserve at most `maxJobUsd` (USD 100) of GPU worker time (each submission's cold start, execution timeout and idle wait), across retries and all stages, or up to `maxRaisedJobUsd` (USD 300) after an audited operator [raise](#raise-a-withdrawals-gpu-cap):

- **Price.** Before a withdrawal's first paid submission, the coordinator reads the RTX 4090's serverless price from Runpod's GPU catalog (`price.serverless` of `NVIDIA GeForce RTX 4090`), in USD per hour. It saves it on the job as `gpuUsdPerHour`, with `gpuPriceReadAt`, in the same conditional write as the first reservation, and uses it for every later submission of that withdrawal.
- **Cap.** The job's cap in GPU-seconds is `floor(maxJobUsd / gpuUsdPerHour × 3600)`, saved as `gpuCapSeconds` in the same write as the price and frozen with it: a later change of `maxJobUsd` doesn't move a withdrawal's cap; only an operator [raise](#raise-a-withdrawals-gpu-cap) does, recording the raised USD amount as `gpuCapRaisedUsd`. A job with reservations but no saved price gets both at its next submission. A saved price without a saved cap, a saved cap that isn't a whole number of seconds or exceeds what USD 100 buys at the frozen price (what `gpuCapRaisedUsd` buys, when set), or a `gpuCapRaisedUsd` that isn't a positive number of at most USD 300 pauses the withdrawal for reconciliation. The examples below use an illustrative price of USD 1.34 an hour, not a value in the code, which always reads the current price from the catalog ([Runpod pricing](https://www.runpod.io/pricing)); at that price the cap is 268,656 seconds.
- **Fails closed.** If the price can't be read, isn't a finite number of at least `minUsdPerGpuHour` (USD 0.50), or the catalog doesn't give exactly one RTX 4090 for the endpoint's pools, nothing is submitted and the withdrawal pauses ("Compute provider configuration or GPU price unconfirmed; nothing was submitted. Resume reads them again."). There is no price in the source to fall back to. The floor bounds what a wrong price can buy: at most `maxJobUsd / minUsdPerGpuHour` = 200 GPU-hours (720,000 seconds) per withdrawal, or `maxRaisedJobUsd / minUsdPerGpuHour` = 600 GPU-hours after a raise.
- **Reservation.** Before every paid submission, the coordinator atomically saves the greater of cumulative reserved seconds and observed compute seconds, plus that submission's reservation, and pauses instead of submitting if this would exceed the cap. A submission reserves a cold start of the worker that may run it (`maxInitSeconds`), its execution timeout and the idle wait of the worker after it: 120 + 420 + 5 = 545 seconds. At the illustrative price a full sweep of both rounds is 244 chunks (70 + 174), 132,980 reserved seconds, and the rest of the cap is 248 pinning units. With no round sweep, the cap holds 492 units.

Reservations are permanent: short runs, failed, cancelled or timed-out jobs, unknown POST outcomes, stage changes and resume requests never refund or reset them. `computeSeconds` is observed execution telemetry, not billing data. Jobs with a recorded legacy submission count reserve 900 seconds per historical submission; missing or invalid accounting pauses for reconciliation.

**What the cap doesn't cover.** The cap is what the reservations above allow, not the Runpod invoice. Runpod bills each worker from its start, through its jobs, to the end of its idle timeout ([worker states](https://docs.runpod.io/serverless/workers/overview#worker-states)). Each submission's reservation covers a cold start, its execution timeout and one idle wait, but not:
- **crash loops.** A worker that fails its start-up self-test or crashes is retried by Runpod, which bills each start until it fails;
- **Runpod's own retries.** Runpod may run a request again after a worker failure, and that can't be turned off. Each request's `policy.ttl` (37 minutes) bounds how long it can be retried or wait to start;
- **Cloud Run, Workflows and Firestore.** The services' instance limits aren't a GPU spending cap.

Anyone holding the Runpod console login or the `qsb-runpod` key can run work outside the cap. Set a spend limit or a low-balance alert in the Runpod account, and keep the account's balance no higher than you'd accept losing to a crash loop.

Before a paid POST, a preparation failure pauses with "nothing was submitted" and leaves the reservation unchanged: fix the cause, then resume. A failure of the POST itself, or a crash after the reservation is saved, is an unknown submission: [reconcile it](#reconcile-an-unknown-gpu-submission), never retry it. After a failed POST the tick saves its progress, logs `{"runpod": "submission_unconfirmed"}` with the slot's `requestToken` and ends normally; the next tick pauses the withdrawal and the ticks after stop its other chunks. The coordinator passes each tick the time left before its deadline: its 90-second handler budget (`server/handler-budgets.json`, deployed as `QSB_HANDLER_BUDGET_SECONDS`), counted from when the tick starts, less the time already spent. A tick still running at the deadline ends the coordinator's process (it logs `{"coordinator": "deadline_exceeded"}`), so the workflow sees a failed call and nothing of that tick runs after it. The service's request timeout is 300 seconds; Cloud Run counts it from when it receives the call, before any cold start or wait for a free instance, so a tick that waited up to 210 seconds to start still ends before Cloud Run fails the call, and the service refuses to start with less than 60 seconds between the two. Each instance serves one request at a time and keeps its CPU between requests (`cpu_idle = false`), so the deadline fires on time and ending the process ends only that tick. A tick starts a paid submission only with 43 seconds left: the reservation write, the POST (at most 20 seconds), the save of its provider ID, and the tick's final save and event settle. Just before the POST it checks again for 38 seconds (all but the reservation write): a reservation write slow enough to leave less sends nothing, logs `{"runpod": "submission_not_sent"}` with the slot's `requestToken`, and leaves the slot without an ID, which the next tick pauses as an unknown submission. It starts a status read only with 83 seconds left: the read, which can take two requests one after the other (a status read Runpod answers with 404 also reads the endpoint's health), and then a POST. It starts the endpoint reading only with 63 seconds left: its three requests go out at once, then a POST. Every Runpod request, the coordinator's first read of the API key from Secret Manager included, ends within 20 seconds; a key read that takes longer refuses that request with nothing sent. Before polling, an unpaused tick checks the chain provider's network, for at most 15 seconds and never into the time the tick's first read needs (83 seconds with chunks to poll, 63 without). A check that passed in the last ten minutes on the same instance is reused without a request. A check that time ends counts as a failed chain read: seven in a row, over five to seven minutes, pause the withdrawal with "Chain provider unavailable", and the paused ticks after poll and cancel its chunks without a chain read. With less than a second for the check, the tick skips it, polls its chunks and sends nothing new. It acts on a chunk newly seen finished only with 18 seconds left, for the save of its GPU time and the tick's end; otherwise the chunk is read again on the next tick. Status reads run up to 16 at once; chunks not read in time are read on the next tick, which starts with the next chunk in turn. Cancellations of running chunks (a paused withdrawal's, or ones a verified hit superseded) also run up to 16 at once, and each starts only with 33 seconds left: the cancellation (at most 20 seconds) and the tick's end. A chunk not cancelled in time stays on the job and is polled and cancelled on a later tick. This narrows timeout exposure but doesn't make the POST and the write atomic.

### Measured GPU usage

Each job's `usage` records the time its GPU chunks took, as Runpod reports each job ([`server/gpu-usage.ts`](../../server/gpu-usage.ts)). Each time a chunk is seen finished, its times are added once:

- `runMs`, the total of Runpod's `executionTime`: the time the chunks executed on a GPU.
- `queueMs`, the total of Runpod's `delayTime`: waiting for a worker, worker start-up and image pull.

`chunks` and `failed` count the chunks by outcome. `unmeasured` counts chunks Runpod reported without one of the two times, including chunks whose record had expired; whatever times they do have still count. A chunk kept on the job, for resume or for an operator's CPU-check review, is marked so it's counted once.

Each tick saves a chunk's time as soon as it sees the chunk finished, before reading the next chunk's status or checking any output. So a tick that then stops for an operator still records it, whether it stops on a status call that failed for good ([provider outages](#provider-outages)), a context or range mismatch, or a completed chunk whose output can't be read or checked. That save holds only the metering, on top of the job as last saved, never the tick's other unfinished changes. If it fails while the tick is already stopping on an unreadable output, the coordinator logs `{"gpuUsage": "record_failed"}` and the chunk stays on the job without `metered` until a restarted tick or a resume polls it. Each chunk is still acted on, including being cancelled, right after its own status is read.

A chunk is metered only once a tick sees it finished. These are seen:
- chunks that finish while the job is searching;
- chunks in flight when the job pauses or the withdrawal ends: the ticks after keep polling them (see [Draining a pause](#draining-a-pause)).

These aren't seen: chunks still running when a deployment switch, an allowlist removal or missing compute configuration pauses the job (see "Some pauses leave GPU work running" below). They finish with nothing polling them, and stay on the job, unmetered, until a resume polls them. Runpod deletes a job's record 37 minutes after its submission (its TTL), or 30 minutes after it finishes, whichever comes first. A chunk polled after its record is gone is read again on each tick, unmetered, until 79 minutes after its submission (`runpodSettledAfterMs` plus the 30-minute retention), then counted as failed and unmeasured.

`usage` is a measurement, unlike the reservations above. It doesn't decide what is submitted, credited or cancelled, and it doesn't change the cap. It isn't a bill: worker start-up and idle time outside a job's own `delayTime` and `executionTime` aren't in it, and nothing reconciles it with the Runpod invoice. A slot on the job without `metered` is a chunk not yet seen finished; before treating `usage` as complete, check that every slot is metered.

### Parallel GPU search

The coordinator runs chunks of one stage side by side:

- **Each chunk is its own paid submission.** Its slot (stage, chunk, request identity: endpoint, request token and input digest) and its 545-second reservation are saved in one conditional write before its POST. Nothing is resubmitted automatically.
- **Credit is contiguous.** Chunks can finish out of order; `attempt` only moves past chunks that have all finished, and finished chunks above it are kept in `completedAttempts`.
- **A verified hit moves the whole withdrawal to the next stage.** Chunks still running for the old stage are cancelled in the same tick and never credited; their reservations are not refunded.
- **Any interrupted or incomplete chunk pauses the withdrawal.** The other chunks are drained (below); resume repeats the interrupted chunk once.
- **A failed CPU check outranks everything.** It pauses the withdrawal and records `reviewHeld`, and nothing in the app clears it: not a verified hit, in the same tick or a later one, and not a resume (see [Stopped work units](#stopped-work-units)).
- **A slot without a provider ID is an unknown outcome** and pauses the withdrawal. The pause is recorded as `phase.cause.unknownSubmission`. Resume and reconciliation read that flag. `error` is the sentence for the pause. A job with no `phase` is read from its status, its holds, and that sentence.

#### Draining a pause

Runpod deletes a job 37 minutes after its submission (its TTL), whatever its state, and a finished job's result 30 minutes after it finishes (`RUNPOD_RESULT_RETENTION_MS`). A status read of a deleted job gets 404. Until 79 minutes after the chunk's submission (its TTL, one execution timeout, a 5-minute margin and the retention: by then it can't be queued or running and no result can remain), that decides nothing: the chunk keeps its slot and GPU, the tick goes on, and the chunk is read again on the next one. After that it reads as expired: a stopped chunk, counted as failed and unmeasured, and its range is repeated as new paid work only by a resume. A 404 while the endpoint's own health read is refused, or for a slot without a usable submission time, is an error that stops the tick for the operator. So a pause doesn't end the withdrawal's ticks while any slot holds a Runpod job ID. Whatever paused it (a stopped or incomplete chunk, a failed CPU check, an unconfirmed provider or price, a changed grinder image, an unknown submission, the owner's pause, a chain outage), each tick after the pause polls the chunks in flight and sends nothing new:

- a running chunk is cancelled, and polled again until it has stopped;
- a stopped chunk, or one a verified hit superseded, is dropped, so a resume repeats its range as new paid work;
- a completed chunk is checked and credited as on an unpaused tick: its output checks, every candidate through the CPU check, and contiguous credit. A verified hit is recorded and moves the withdrawal to the next stage, but the pause and its reason stay until a resume. A hit that finishes the search moves the withdrawal to `awaiting_authorization` and clears the pause, as it would unpaused, unless a review is held (below). Candidates the CPU doesn't accept, on this tick or an earlier one, replace the pause reason with "GPU candidates failed independent CPU verification" and record `reviewHeld` on the job; that chunk stays on the job with its job ID (`heldForReview`) and is never polled or dropped again. While `reviewHeld` is set the withdrawal stays paused even when a later hit finishes the search: resume, the solved result, authorization and submission are all refused.

The ticks end once no slot holds a job ID, other than a chunk kept for CPU review. A chunk kept for review stays on the job even after the withdrawal ends. Two pauses leave finished chunks unchecked on the job with their IDs, and end once nothing is running: a pin this deployment doesn't serve (the coordinator can't check their outputs) and an unknown submission (reconcile it first, then resume, within the retention). A resume, a reconciliation or another workflow start moves the job to a new revision, which ends the draining ticks.
- **The reservation per chunk is unchanged:** N GPUs reserve N × 545 seconds at a time. Search finishes up to N times sooner for the same total reservation.

A withdrawal whose in-flight GPU work was recorded on another compute provider, or on a slot without this provider's request identity, is never polled, cancelled or given new work here. It pauses with "GPU work recorded on a retired compute provider" and needs operator reconciliation; the job records `retiredProviderWork`, which nothing clears, and resume refuses it (`operator_review_required`).

A withdrawal pinned to a release this deployment no longer registers or searches, or with no pin, pauses with "isn't served by this deployment" and nothing is submitted. Its chunks in flight are polled and cancelled by the ticks after the pause, and their provider IDs stay on the job ([draining a pause](#draining-a-pause)).

**Changing `workersMax`, `executionTimeoutMs`, `maxIdleSeconds` or `maxInitSeconds`** is a capacity change: never while a chunk is running.
1. Pause each running withdrawal in the app and wait until its GPU jobs have stopped (the endpoint's queue is empty).
2. Change `server/gpu-spend.json` through a reviewed PR and deploy the app from that commit.
3. Set the endpoint's maximum workers (at most the new `workersMax` and the workers Runpod grants the account), execution timeout (exactly `executionTimeoutMs`), idle timeout (at most `maxIdleSeconds`) and start-up timeout (at most `maxInitSeconds`) to match. Until they match, the coordinator submits nothing.
4. Resume the withdrawals.

### Per-owner limits

Three Terraform variables, all off by default, limit one owner. They reach the API and coordinator services only and only add refusals: the per-job allowance above always applies. See [API.md](API.md#per-owner-limits) for the routes and error codes.

**Every limit is per address.** An owner is the address string exactly as the wallet signed in, with no normalisation: a differently spelled form of the same wallet address is another owner, with its own `OWNER#` partition, slots and GPU budget. Without an allowlist, a fresh address gets fresh limits; with one, a partner with N listed addresses gets N of each.

**`owner_allowlist`** (`QSB_OWNER_ALLOWLIST`): only listed addresses may register vaults, deposit, create or resume withdrawals, or register webhooks. Terraform refuses a list over 2500 characters (joined with commas). Before setting or shrinking it:
- **Inventory owners with a confirmed vault or a live withdrawal.** An unlisted owner with a funded vault can't create a withdrawal at all (403), and only that owner's withdrawal can spend the vault, so the funds wait until the owner is listed. Leaving `POST /api/jobs/:id/submit` open only helps an owner whose withdrawal is already solved.
- **Unlisted owners' live withdrawals pause at their next coordinator tick**, and their executions end. Their running Runpod jobs aren't cancelled: that time is already reserved, and they run to completion with nothing polling them. Resume stays refused (403) until the owner is listed again; then resume polls the saved provider IDs. Re-list promptly: Runpod deletes a job's record 37 minutes after its submission, or 30 minutes after it finishes, whichever comes first. A chunk whose record is gone is read again on each tick until 79 minutes after its submission; then it counts as stopped, and the resumed withdrawal repeats its range as new paid work.

**`owner_max_active_jobs`** (`QSB_OWNER_MAX_ACTIVE_JOBS`): a withdrawal holds a slot only while queued or searching. Pausing it, or its reaching failed, awaiting_authorization, submitted or confirmed, frees the slot on that status write. The only ways back to queued or searching claim a slot again, in the same transaction as that write, through the owner's `LIMIT#ACTIVE_JOBS` row: creation, resume (429 `owner_active_withdrawal_limit` at the limit, nothing written or started) and an operator's provider-id reconciliation of a paused job. The fence row also names the last claimant, so a half-visible concurrent claim still counts. Of two claims racing for the last slot, one gets a conflict and writes nothing. Withdrawals created before the limit was set count too. The coordinator never un-pauses a job, and pause stays unrestricted.
- **Some pauses leave GPU work running.** The limit caps concurrent claims, not instantaneous GPU use. A pause from a disabled deployment, allowlist removal or missing compute configuration frees the slot but doesn't cancel the chunks already running; they finish with nothing polling them, and the owner may create or resume another withdrawal meanwhile. The overlap is bounded by the chunks in flight at the pause, each at most one `executionTimeoutMs`, and each was charged to the owner's GPU budget before its POST, so total spend stays capped. Every other pause, a user pause included, cancels them on the ticks after ([draining a pause](#draining-a-pause)).
- **Reconciliation.** The reconcile CLI refuses before any write unless `QSB_OWNER_MAX_ACTIVE_JOBS` is the deployed value, a positive integer, or `off`, as described below. A `--provider-id` decision that resumes search claims a slot with the attachment. At the limit it refuses with `OwnerActiveWithdrawalLimit` and writes nothing, so pause another of the owner's withdrawals or raise the limit, then retry. An image-held withdrawal stays paused, and its drain needs no active withdrawal slot. With `off` the claim refuses with `OwnerActiveJobLimitRecorded` if the owner has a `LIMIT#ACTIVE_JOBS` row, since a limit has been in force: check the deployment's value again. If the limit really is off now, delete that row (it only fences claims) and retry. A `--not-submitted` decision leaves the job paused and claims nothing. Any subsequent resume claims a slot. The claim queries the owner's `JOB#` rows, which the operators' records role allows.

**`owner_max_gpu_seconds`** (`QSB_OWNER_MAX_GPU_SECONDS`), at least one submission's reservation (545 seconds today); Terraform refuses less, and the services treat less as invalid:
- **One write.** The coordinator commits the `OWNER#` job row, the `SYSTEM#RUNPOD#` admission row and, when configured, the owner's `LIMIT#GPU_SECONDS` row in one Firestore transaction. Firestore IAM is database-wide, so the coordinator's records role covers all three rows; no per-row grant is involved.
- **Charging.** Before each paid POST, the coordinator charges the owner in the same conditional write as the job's reservation: what the job has reserved beyond its `ownerGpuChargedSeconds`. A job that started before the limit was set is charged its earlier reservations at its next submission; withdrawals that finished earlier are never charged. Charges are never refunded, whatever the outcome.
- **At the budget** the coordinator behaves as at the per-job cap: it starts no new paid submission, lets running chunks finish, and pauses with "Owner GPU-time budget reached". It never touches or resubmits in-flight work. Job creation is refused once less than one submission's reservation is left, and fails with a 409 if another withdrawal charges the budget in between, so no inputs are reserved to a withdrawal that can't search.

To give an owner more GPU time, raise the variable and apply, then resume their paused withdrawals. Lowering a limit below current use refuses new work only. Record any change in the deployment record, as for the mainnet switches.

## Alarms and incidents

The stack has Cloud Monitoring alert policies (`terraform/workflow.tf`):
- `qsb-api errors`, `qsb-coordinator errors`, and `qsb-webhooks errors` when the dispatcher is on: any 5xx response of that service in a 5-minute window. The coordinator and the dispatcher answer 500 whenever their handler fails, so these cover their errors too;
- `qsb-withdrawal failures`: any failed withdrawal execution;
- `qsb-withdrawal needs an operator`: a withdrawal is paused and only an operator can get it going again ([below](#withdrawals-paused-for-an-operator));
- `qsb stray payments`: a newly flagged stray payment.

They notify the channels in `alert_notification_channels`; with none set, the policies exist without notifications. The project owners own that routing and its delivery test. No alert watches the Runpod account: Runpod deletes each job at its TTL (37 minutes after submission), and the coordinator never submits a replacement on its own.

On an incident:
1. Stop new work: turn the mainnet switches off (above), or pause the affected withdrawals. `max_instances = 0` freezes the whole stack (every service scaled to zero instances), but every running withdrawal execution then fails once its remaining [restarts](#withdrawal-workflow-failures) are used, and needs reconciliation: after some 20 minutes or more if it has used none, within minutes if it has used all three. If the stack is unfrozen before that, the withdrawals go on by themselves and can send new paid work: prefer the switches.
2. Preserve unknown paid outcomes and reconcile them from the provider record. Never retry blindly, and never treat the loss of a local process as proof that remote GPU work stopped.
3. Keep backups, passphrases and credentials out of the incident record. Record public identifiers only.

### Who called the API

The API writes one access line for each request its code answers, in Cloud Logging under the `qsb-api` service (`resource.type="cloud_run_revision"`, `resource.labels.service_name="qsb-api"`), as the entry's `jsonPayload`: `{"access": {"time", "method", "path", "status", "requestId", "caller": {"address"}}}` (`server/cloud-run.ts`). Cloud Logging's `_Default` bucket keeps entries for 30 days; Terraform doesn't change that.

- **`caller.address`** is the IP address the load balancer received the request from. The load balancer appends that address, then its own, to `X-Forwarded-For`; the API logs the second-to-last entry, and only when it's an IP address. Anything before it is the caller's own claim and isn't logged.
- **`requestId`** is the request's trace ID, from the `X-Cloud-Trace-Context` header the load balancer adds. Cloud Run's own request log entry for the same request carries the same trace.
- **Scope:** frontend requests aren't logged by the API: the load balancer serves them from the bucket and never reaches it, and the load balancer's own logging isn't turned on. A request that times out, runs out of memory or crashes the container, or that Cloud Run refuses before the code runs, has no access line. Cloud Run writes its own request log entry for every request it receives (`logName` ending in `run.googleapis.com%2Frequests`), including those, and that entry records a client address too.
- **`status`** is what the API returned, not always what the caller got: a caller that stopped waiting, or an error in front of the service, isn't in it.

To find who made a request, read the service's logs by trace:

```sh
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="qsb-api" AND jsonPayload.access.requestId="<trace id>"' \
  --project qsb-app --freshness 30d --format json
```

Searches can leave copies of their own: Logs Explorer keeps a history of recent queries, and where the organisation turns on Data Access audit logs for Cloud Logging, each read is recorded there with its filter. So search by `requestId`, or by the post-deploy check's own path. A search by a vault, job or transaction path, or by an address, leaves that value in those records, and counts as a copy under the rule below.

These lines are personal data. The address identifies the caller, and paths name vaults, jobs and transactions (for example `/api/transactions/<txid>/status`), so a line can tie a caller's IP to their vault or to an on-chain transaction.

- **Who can read them:** the operators (`roles/logging.viewer`) and project owners. `qsb-deploy` could also read them: it can grant itself `roles/logging.viewer`, and as Logging configuration writer it could route them elsewhere with a sink.
- **Use:** read them only for:
  - a security investigation;
  - triage of an API error or alert;
  - the post-deploy check of the logged address in `docs/STATUS.md`, which reads only its own requests, found by the path only it uses.

  Fetch only the records you need. Use `resource.labels.service_name="qsb-api" AND severity>=ERROR` for the errors the code logs. For a timeout, out-of-memory or crash, which the code doesn't log, read Cloud Run's request entries with `httpRequest.status>=500`, then that request's own entries by its trace. Don't browse the service's logs or stream them: they show every caller's line.
- **Copies:** don't copy a line's `caller` field or path out of Cloud Logging without a reviewed decision. That covers files, issues, chat, exports and sinks. In an incident record, refer to a line by its time and `requestId`. That keeps the record to public identifiers (step 3 above), and the lines themselves expire with the bucket's retention.
- **Retention:** don't extend the 30 days without a reviewed decision.

### Stray payments

`qsb stray payments` fires when the API flags more confirmed payments to a vault's script beyond its recorded deposit than it had recorded ([API](API.md#stray-payments)). When it flags a payment, the API logs one JSON line, `{"severity": "WARNING", "strayPayment": {"vaultId": …, "count": …, "newCount": …, "sats": …, "outputs": ["<txid>:<vout>"]}}`, which Cloud Logging keeps as the entry's `jsonPayload`. The log-based metric `qsb-stray-payments` counts `qsb-api` entries with `jsonPayload.strayPayment.newCount >= 1` (`terraform/workflow.tf`); read the logs with the same filter to find them. `count` and `sats` cover all the vault's stray outputs; `outputs` names those newly listed, and the vault's stray-payment record lists at most 20. The line names the vault, not the owner.

Only that line raises the alert. Every other line the API writes puts what a caller chooses, such as a request path, inside its own field (`jsonPayload.access.path`, for example), never at the top level, so a caller can't raise it. A failed check logs `{"strayPayments": "lookup_failed"}` (the chain lookup) or `{"strayPayments": "record_failed"}` (the vault row write) with the error class. The alert doesn't count it, and the next run of the funding route checks the vault again.

The owner sees the payment in the vault list and gets a `deposit.stray_payment` event. A payment is flagged when the funding route next runs for that vault. The webapp runs it on its own for each funded or withdrawn vault about once an hour while it's open ([API](API.md#stray-payments)), so an owner who never opens the app isn't flagged until an SDK or API call makes that request.

- Don't try to spend it, and don't build a transaction that does. No withdrawal the app builds includes it. Spending it would reuse the vault's one-time material, and whether that could ever be safe is a question for the QSB author, outside the app.
- The vault's own deposit is unaffected and withdraws as usual.
- Record the vault id and outpoints in the incident record, and nothing else about the owner.

### Withdrawals paused for an operator

When a tick finds or leaves a withdrawal paused and a resume would be refused, or would only pause again at the withdrawal's GPU cap, the coordinator logs one JSON line per execution and reason, `{"severity": "ERROR", "operatorNeeded": {"jobId": …, "reason": …}}`. The log-based metric `qsb-operator-needed` counts `qsb-coordinator` entries that have `jsonPayload.operatorNeeded.reason` (`terraform/workflow.tf`), which raises `qsb-withdrawal needs an operator`. The execution itself ends normally, so `qsb-withdrawal failures` doesn't fire. `reason` is the code resume would answer, or `gpu_limit`:
- `reconcile_required`: a paid submission has no recorded outcome. [Reconcile it](#reconcile-an-unknown-gpu-submission).
- `operator_review_required`: a held CPU review, a changed grinder image, work on a retired provider or an exhausted range. The withdrawal's `error` says which ([stopped work units](#stopped-work-units), [endpoint check](#endpoint-check)).
- `gpu_limit`: the withdrawal's `error` says which. "GPU-time budget reached": raise its cap with `scripts/raise-gpu-cap.ts` ([spend cap](#spend-cap)) or leave it paused. GPU accounting that is invalid or unavailable: the script refuses it, so find what is wrong with the record first. An owner's GPU budget that is used up isn't reported here.

The line names the withdrawal, never its owner. No other pause the owner can resume logs it. The owner's own pause does when it finds a submission without a recorded outcome. A workflow continuation may log a reason again.

### Provider outages

A status read, cancellation, configuration, health or image read that Runpod doesn't answer (a failed or timed-out request, HTTP 408 or 5xx), or that couldn't be sent because Secret Manager didn't return the API key, decides nothing. The chunk keeps its slot, the other chunks are still read, checked and credited, nothing new is sent, and the next tick asks again after 15 seconds. The tick logs `{"coordinator": "provider_unavailable", "error": …, "since": …}`, where `since` is when the outage began for this withdrawal. A tick that reaches Runpod with every request answered clears it, unless it skipped one for lack of time.

After 20 minutes (`PROVIDER_OUTAGE_LIMIT_MS`, 10 less than Runpod keeps a finished result), a tick with an unanswered status read, cancellation or image read saves its progress and fails for an operator, and an unanswered configuration or health read pauses the withdrawal with "Compute provider configuration or GPU price unconfirmed", which the owner can resume. So a result that finished as the outage began can still be fetched for at most about 10 minutes after that, and for less, or not at all, if its chunk waited before it ran: Runpod also deletes every job 37 minutes after its submission. The workflow's automatic restarts may use that time up: see [what to do at the first alert](#withdrawal-workflow-failures). A workflow continuation carries the start of the outage over. Any other refusal, such as HTTP 401 or a malformed reply, isn't an outage: a status read or cancellation fails the tick at once, and a configuration read pauses. An image read is the exception: any failure but a 429 is treated as unanswered, since finished results wait for it. A paid POST is never part of this: whatever its failure, it is never sent again.

### Withdrawal workflow failures

The `qsb-withdrawal` workflow's `coordinateSearch` step calls the coordinator service over HTTPS with an OIDC token for the workflow's service account (`terraform/workflow.tf`). When Cloud Run answers 429 because no coordinator instance is free, for example because more withdrawals tick at once than `max_instances` allows, the workflow retries the call up to 6 times with exponential backoff (3 seconds at first, doubling, at most 120 seconds between tries). Cloud Run refuses such a request before the coordinator runs, so this retry can't repeat paid work. The coordinator itself never answers 429 or 503 (`server/cloud-run.ts`).

**Automatic restarts.** After any other error of the coordinator call (a timeout: the call waits 305 seconds; a 5xx from the coordinator; a lost connection; or throttling that outlasts the retries), the workflow waits 6.5 minutes and runs a new tick, at most 3 times over a withdrawal's run, workflow continuations included. The wait is Cloud Run's 300-second request timeout plus the coordinator's 90-second handler budget, so the failed tick can't still be running. The new tick starts from the stored withdrawal and never repeats a paid POST: a submission without a recorded outcome pauses the withdrawal for [reconciliation](#reconcile-an-unknown-gpu-submission), as on any tick. It carries `"afterConflict": true`, so it polls and settles only, and the tick after it sends new paid work as usual. If it ends at its chain check without polling, the hold moves on to the next tick. A 5xx raises `qsb-coordinator errors` at the first failure, so that alert can come from a withdrawal that then goes on by itself; `qsb-withdrawal failures` fires only when the execution fails. Throttling, any other 4xx answer and a lost connection raise no alert before that: about 20 minutes, or over 30 for throttling. Where this runbook says a tick fails or stops for an operator, these restarts come first, and so they do after a conflict line with `"outcome": "operator"`. Look into the first `qsb-coordinator errors` alert at once: a failure that repeats can use up the time Runpod keeps a finished result, 30 minutes at most. Fix a cause such as a refused API key without waiting for the execution to fail, and let the next restart pick the withdrawal up. After a [provider outage](#provider-outages), once Runpod answers again, don't wait if the job is `searching` and no submission lacks its ID: restart polling now, as in "Restart polling with no unknown submission" below. It records a new revision, so the waiting execution ends at its next tick. For a paused job, leave the restarts running. After an output the tick couldn't read, polling again gives the same error while Runpod still has the job: save its output at that first alert, then investigate. Once Runpod has deleted the job, the withdrawal goes on by itself, can send new paid work, and later pauses as "Compute interrupted" without an operator alert.

Chain lookups go to two public APIs, blockstream.info and then mempool.space, unless `ESPLORA_URL` names one provider to use alone (Terraform sets none). If one gives an error, too many requests (429) or another network's genesis hash, or takes three seconds, the other is asked too, and the first answer wins. Each provider's network is checked before its answers are used. The next lookup starts with whichever answered last, or with the other provider after a lookup that failed. "Transaction not found" is an answer, not a failure. An input check is the exception: before a payment input is used, a withdrawal is created or submitted, every provider must report the input's transaction confirmed in the same block (otherwise `input_unconfirmed`) and agree on whether the output is spent (otherwise 503 `chain_unavailable`), so one provider alone can't make a spent or unconfirmed input look usable. Meanwhile, a provider that answered 429 is asked again up to twice, after half a second and then a second and a half, or after the `Retry-After` it sends if that is at most five seconds. A lookup takes at most 15 seconds. Only lookups are repeated; nothing that submits is. A lookup that still has no answer fails with 503 `chain_unavailable`, or with 409 `chain_error` if every provider served another network or an oversized answer. Each instance reuses a provider's passed network check for ten minutes, so a search makes one chain request every ten minutes per instance rather than one a tick.

Each of these failures logs `{"chainProvider": "chain_unavailable", "host": …, "httpStatus": …}`, without the transaction or address. A provider that was only slower than the other logs nothing. `httpStatus` is null when no response came, and `chainProvider` is `chain_error` for another network or an oversized answer. Any other malformed answer fails the lookup with `chain_error`, without this line and without asking the other provider. Both providers limit requests by caller address, and Cloud Run's outgoing addresses are shared with other Google Cloud customers, so a 429 can come from someone else's traffic. If both hosts keep answering 429, fewer requests may not help: the service needs its own outgoing address or a provider account.

The coordinator separately retries its read-only chain identity checkpoint on a transport failure, failed response body or unavailable HTTP response. A check that runs past the time the tick can give it (see [Spend cap](#spend-cap)) counts as a failure too. It waits 15, then 30, then 60 seconds between attempts, makes no paid submission during those waits, and preserves the consecutive failure count across workflow continuations. A successful check resets that count. On the seventh consecutive failure, after five to seven minutes, it writes `paused` with a chain-provider error and keeps polling its existing provider IDs through the paused path, cancelling active work until cancellation is confirmed. Unknown submission intents remain fenced for operator reconciliation, and GPU reservations are retained. Resume requires the owner after checking the provider. A wrong genesis from every provider, or a malformed response, is not treated as a temporary outage. These retries never repeat a paid POST.

**Store conflicts.** When the database refuses one of a tick's writes (`Conflict`: a version check failed, or Firestore refused the commit with `ABORTED` or `ALREADY_EXISTS` and reading the write back showed it hadn't landed), the coordinator logs one line:

```json
{"coordinator": "store_conflict", "check": "commit", "rows": ["OWNER/JOB"], "grpcCode": 10, "paidPostStarted": false, "conflictRetries": 1, "outcome": "retried"}
```

`check` is `version` when the store read the row and found another version (the line then carries `expected` and `stored`, `null` meaning no row), `duplicate` when one write names the same row twice, `commit` when Firestore refused the commit (with its gRPC code: 10 is `ABORTED`, 6 is `ALREADY_EXISTS`), or `unknown` for a Conflict raised outside the store's checks, such as an owner GPU budget that kept changing. `rows` names only the kinds of the rows involved: for each key, the upper-case tag before its first `#`, or the whole key when it has no `#` and is an upper-case tag (`ADMISSION`), and otherwise `OTHER`. It never names an owner, address or job ID. If the tick started no paid POST, the coordinator answers 200 with the state the workflow sent, `conflictRetries` and `polls` counted up, and a 5-second wait (`"outcome": "retried"`). It carries `chainReadFailures` as the tick left it: 0 if its chain check passed, the new failure count if the chain-provider pause it saved on a last failure was the refused write (so the next failed check pauses), otherwise the count it was sent. The next tick reads the job from the store again, so whatever the refused write would have recorded is redone from what is stored: finished chunks are polled and CPU-checked again before any credit, GPU time already saved isn't counted twice, and reservations stay. What the stored job already needs from an operator, it still gets: an intent saved without its POST (`submission_not_sent`) pauses as an unknown submission, for [reconciliation](#reconcile-an-unknown-gpu-submission). A held review whose save is refused is saved again on the job's latest version before the tick is retried, when the tick still has the time for it and that version's chunk isn't held yet, and the next tick reads it back; when the tick lacks that time, the next tick checks the chunk again and holds it; when that version already holds the slot or no longer has it, nothing is saved again and the chunk isn't polled again. The retried state carries `"afterConflict": true`: that next tick sends no new paid work, polling and settling only, and the tick after it fills free GPUs as usual. If that next tick ends at its chain check without polling (a chain-read wait, or the chain-provider pause it saves on a last failure), the hold moves on to the tick after it.

Provider calls the refused tick made aren't undone. If it cancelled chunks that a verified hit superseded, the hit wasn't saved, so the next tick still sees them as chunks of the current stage. One it reads as cancelled, when that tick leaves the hit unsettled (for example: too little time left to settle it, a deferred read of the endpoint's image, or a status read of the hit's chunk that was rate limited or that Runpod answered 404 within its retention window), pauses the withdrawal as "Compute interrupted". The paused drain then CPU-checks and records the hit, and the owner resumes ([Stopped work units](#stopped-work-units)). A cancelled chunk that a resume marked to be repeated once is dropped and its range repeated instead, as that resume allowed. If the hit then stays unsettled beyond the tick after the retry, a later tick may send that range again as new paid work, within the usual reservation and cap, and cancels it once the hit is recorded. A hit whose result can't be read fails the tick for an operator, as on any tick.

A tick that completes drops the count, except a tick after a retry that reaches the point of sending new paid work (and holds it back), and a tick that ends at its chain check (a chain-read wait, or a saved chain-provider pause): those carry it on. A tick after a retry that ends earlier, such as a paused drain or a pause it saves before that point, drops it. So a Conflict that recurs on every tick allowed to fill still reaches the limit. A workflow continuation drops both the count and the hold on new paid work, so a new execution's first tick may fill. A newer revision still ends the execution on its next tick. The coordinator answers 500 for an operator (`"outcome": "operator"`) instead when the tick had started a paid POST, whatever that POST's outcome, or when the count is already 3 (`"conflictRetries": 4` in the line). Any other store error, such as `WriteOutcomeUnknown`, still fails the tick.

Any failed execution needs an operator, and every failed execution raises `qsb-withdrawal failures`. An error of the coordinator call after the third restart ends in `needsOperatorAttention`, which raises `WorkflowInterrupted` ("Reconcile durable intents and provider IDs before retrying paid work."). After 1,000 polls the workflow starts a new execution of itself with the withdrawal's identifiers and ends; that call is never retried, so its failure fails the execution too. An execution can also fail outside these steps, for example when Workflows' own limits stop it. So key on the failed execution, not on the error. Either way the coordinator may have run, so don't restart the execution by hand. Reconcile durable intents and provider IDs first, as in [Reconcile an unknown GPU submission](#reconcile-an-unknown-gpu-submission).

**Restart polling with no unknown submission.** This applies when the job is `searching`, has at least one chunk with a `runpodId` in `parallelSlots`, and has no chunk without one. Its chunks go unpolled until polling restarts, and Runpod deletes a finished chunk's result 30 minutes after it finishes. Don't pause it first. Run the provider-ID decision with the recorded ID of a chunk whose result Runpod still holds, such as the newest one or one still queued or running:

```sh
npx tsx scripts/reconcile-submission.ts OWNER JOB --provider-id RECORDED_RUNPOD_ID --operator OPERATOR --evidence audit://incident/reference
```

It records a new polling revision and starts a new execution, which polls every chunk. If Runpod no longer knows the ID, the CLI refuses: with `ReconciliationFailed` up to about 79 minutes after the chunk's submission (the request policy's 49 minutes plus the 30-minute result retention), and with `ProviderJobExpired` after that. Pass another recorded chunk's ID. The CLI also refuses a job whose earlier `--not-submitted` replacement hasn't been used yet (`oneSubmissionAllowed` still set: `DecisionAlreadyRecorded`). A paused job is accepted only when it is paused for an unknown submission, or for a [held drain](#reconcile-an-unknown-gpu-submission) with an ID recorded on one of its unheld chunks; a held-review pause without one refuses with `ReviewHeldDrainRequiresKnownId`, and other states with `UnknownSubmissionRequired`, unless an earlier check (such as `RetiredProviderWork` or `ProviderIdAlreadyAssigned`) refuses first. For a `queued` job whose chunks are still draining, have the owner pause and resume it through the API, which starts a new execution.

### Stopped work units

A work unit can end without credit. How the app records it depends on what the worker and Runpod report ([job output](../../worker/gpu/README.md#job-output)):

- **Paused, "Compute interrupted"**: Runpod reports the job failed, cancelled or timed out, its record is gone 79 minutes after its submission ([Draining a pause](#draining-a-pause)), or the worker returned `failed` (a hit that doesn't reproduce or is outside the range, a grinder error or `@lost`, a malformed done record, or an input it refused). Resume repeats the same bounded range, or a new pinning unit, as new paid work.

  A chunk whose record was gone usually waited out its TTL in the queue: the endpoint couldn't start as many workers as its maximum (Runpod granting fewer, or no RTX 4090 free). Before resuming, check the endpoint's workers (`throttled` in its health, or the console) and set its maximum workers to what can actually start ([workers granted by Runpod](#gpu-capacity-and-spend)); the coordinator never queues more than that maximum across withdrawals.
- **Paused, "Incomplete work unit"**: the worker returned `interrupted` without a full solution the CPU accepts, for example a round whose range wasn't finished within its grind time. Resume repeats it.
- For both: preserve the job ID, range and worker output, find the cause, and resume only after correcting it. If the fix needs a new grinder release, resume can't use it: the withdrawal keeps the release it pinned when it was created ([changing the pin](GRINDER.md#changing-the-pin-or-the-image)).
- **Paused, "GPU candidates failed independent CPU verification"**: the coordinator's CPU reference refused at least one candidate from a unit. The worker returns only hits upstream's `HitChecker` classifies as full solutions. A refusal includes failure of the full predicate or an earlier gate, or an exception during the CPU check. The coordinator applies a hit from a unit only if the CPU accepts every returned candidate. A unit with no candidates follows the usual range-credit rules. The unit is not credited, even if the worker reported its whole range done; its chunk stays on the job with its Runpod job ID (marked `heldForReview`), the coordinator commits `reviewHeld` and the operator evidence immediately in one conditional write, and nothing is resubmitted. The held chunk is never polled or dropped, whatever happens to the withdrawal after. A verified hit from another chunk is still recorded, but while `reviewHeld` is set the withdrawal stays paused with this reason, even when the hit finishes the search: the solved result (`solved_result_unavailable`), authorization and submission (`job_state_invalid`) are refused. Other chunks of the withdrawal in flight are drained ([draining a pause](#draining-a-pause)): running ones are cancelled and finished ones checked and credited.

  What the operator can do: read the chunk's slot from the job row (`parallelSlots`, the entry with this stage and attempt: its `runpodId` and `providerSubmission`), and the bounded candidates, grinder digest and prior public solution context from `gpuReviewEvidence` on the same row. The evidence stays outside the public job object and remains available after Runpod deletes its result. Re-check each candidate with `checkPqbHit` (`src/lib/pqb.ts`) against the job's packet to find which side is wrong. Both sides refuse SIGHASH_SINGLE-class digests for the packets this app sends, so a candidate in that class points at the worker ([PQB support](../PQB.md#search-and-release-selection)). Nothing in the app clears this pause or `reviewHeld`. Resume refuses it (409 `operator_review_required`), whatever the pause reason says later. The vault funding and any helper outpoint stay reserved. Moving the withdrawal on needs a reviewed decision and change; never edit the job row to resume it or to credit the unit.

  If the drain workflow failed, rerun the [provider-ID command](#reconcile-an-unknown-gpu-submission) with the recorded ID of any remaining chunk that has no `heldForReview` flag. The command records a new polling revision and the coordinator drains the remaining unheld chunks. The command uses the recorded ID even if the provider has deleted its result. It refuses to attach an ID, restart from a held chunk or approve replacement work (`ReviewHeldDrainRequiresKnownId`). The withdrawal remains paused and retains its hold, evidence and reservations.
- **Search range exhausted.** A round with no hit in any unit waits for any superseded chunks to stop, then restarts at the next pinning unit. A withdrawal that still runs out of range pauses with "Search range exhausted; a reviewed new range is required", and resume refuses it.

A failed, interrupted or truncated range never receives completion credit.

## Reconcile an unknown GPU submission

The outcome of a paid Runpod `/run` POST may go unrecorded after a timeout, connection error, 5xx, 4xx refusal, or a crash between saving the intent and saving the job ID. After a failed POST, the next tick, or the owner's own pause before it, pauses the withdrawal with "Submission outcome unknown", and that tick raises `qsb-withdrawal needs an operator`. After a crash, the workflow's restart does the same about 6.5 minutes later. If the execution failed for good with the job still `searching` and the slot missing its ID, have the owner pause the withdrawal through the normal API before running reconciliation. A job already paused with "Submission outcome unknown" is ready for reconciliation. `/run` has no idempotency key, so the coordinator never retries it. An operator reconciles it with `scripts/reconcile-submission.ts`, which needs an explicit decision with an operator identifier and a public evidence reference. Don't put credentials, wallet material or raw logs in the evidence argument. The identifier is an operator assertion: nothing checks it against the Google account that runs the CLI.

Before the paid POST, the coordinator saves the chunk's slot with its request identity, `providerSubmission`: the endpoint ID, a fresh `requestToken` and the `inputSha256` of the request, in the same write as `searching` and the reservation. The worker echoes the token and digest in its output, and a result is accepted only if both match. When Runpod answers the POST without accepting it, the coordinator logs `{"runpod": "submission_not_accepted", "httpStatus": <status>, "requestToken": <token>}`.

**Environment.** `RECORDS_COLLECTION=records` (without it the CLI refuses rather than use a store in its own memory), `GOOGLE_CLOUD_PROJECT=qsb-app`, `RUNPOD_ENDPOINT_ID`, `RUNPOD_API_KEY_SECRET` (the secret version's resource name, `projects/qsb-app/secrets/qsb-runpod/versions/latest`), `QSB_GRINDER_IMAGE`, `WORKFLOW_NAME` (`projects/qsb-app/locations/europe-west2/workflows/qsb-withdrawal`) and `QSB_NETWORK=mainnet`, with the deployment's values. Also set `QSB_MAINNET_ENABLED` explicitly to `"true"` or `"false"`. It must match the deployed value: verify the last deploy run's summary or uncached `GET /api/config` (`operationsEnabled`, with `network` equal to `mainnet`). Always set `QSB_OWNER_MAX_ACTIVE_JOBS` to the deployment's `owner_max_active_jobs`: a positive integer, or the literal `off` when that variable is null (check `ownerLimits.maxActiveJobs` in uncached `GET /api/config`); see [Per-owner limits](#per-owner-limits). Missing or malformed values refuse before application imports, credentials, or database or provider reads and writes.

The CLI needs to read the job and vault records and write, in one Firestore transaction, the job, the `RECONCILIATION#` and `RECONCILIATION_REQUEST#` audit rows (and, when a `--provider-id` decision claims an owner's withdrawal slot, query the owner's `JOB#` rows and write its `LIMIT#ACTIVE_JOBS` row) and the owner's `EVENT#` row. It reads and writes the owner's `WEBHOOK#<owner>` / `WEBHOOKS` row to queue webhooks, never to send them. To restart polling it creates the `WORKFLOW#` claim ([Reconcile a workflow start](#reconcile-a-workflow-start)) and needs to start executions of the configured workflow. An operator's roles cover all of it ([Operator session](#operator-session)). It reads the job's status and the endpoint's health from Runpod with the API key in `qsb-runpod`, which it reads with your own Application Default Credentials. Operators can read that secret, as can the coordinator's service account; no other service account can. The key stays in the CLI's memory and goes only to Runpod's API; the CLI refuses with `ReconciliationFailed` when it can't read it. It never submits or cancels Runpod jobs and does not broadcast.

**Decisions.** Pick the one the evidence supports:

1. **The job exists.** Attach its Runpod job ID. Runpod has no lookup of a job by the request that made it: find it in Runpod's record of the endpoint's requests (its input carries the slot's `requestToken`).

   ```sh
   npx tsx scripts/reconcile-submission.ts OWNER JOB --provider-id PROVIDER_ID --operator OPERATOR --evidence audit://incident/reference
   ```

   The CLI refuses an ID already assigned to another chunk of this withdrawal (`ProviderIdAlreadyAssigned`) before reading the provider. A job Runpod doesn't know is refused (`ProviderJobExpired`, or an error while its result could still be retained). A completed job must echo the slot's request token and input digest, and its output must match the stored manifest, stage, attempt, kernel and exact range. The coordinator still validates the output and CPU-checks the hits before crediting the chunk.
2. **Runpod refused it,** with a recorded HTTP 400–499 answer to this chunk's POST (the `submission_not_accepted` log line with the slot's `requestToken`; not the endpoint check, a timeout, a connection error or a 5xx). Authorize exactly one replacement:

   ```sh
   npx tsx scripts/reconcile-submission.ts OWNER JOB --not-submitted rejected-before-acceptance --http-status 429 --operator OPERATOR --evidence audit://incident/rejection
   ```

   `--http-status` must be an integer from 400 through 499; it is stored in the job decision and the audit row. The tool validates the recorded code, not the external truth of the evidence reference.
3. **No answer was recorded** (a timeout, connection error or 5xx, or a `submission_not_sent` line with the slot's `requestToken`: the tick ran out of time before the POST), and the job can't be found. After the TTL has run out, authorize one replacement:

   ```sh
   npx tsx scripts/reconcile-submission.ts OWNER JOB --not-submitted ttl-expired --operator OPERATOR --evidence audit://incident/ttl-and-drain
   ```

   It requires at least 49 minutes since the slot's saved submission start: the request's 37-minute TTL, after which Runpod deletes it whatever its state, plus one 7-minute execution timeout for a worker that took it just before, plus 5 minutes. After that the request can neither start nor still be running, whether or not Runpod accepted it.

Decisions 2 and 3 also require the endpoint to be drained: its health must show no job in queue and none in progress. The endpoint is shared by every withdrawal, so pause the others and wait for their chunks to stop first. A `--not-submitted` decision leaves the original endpoint capacity claim to expire, 49 minutes after the saved intent under the current request policy. The reconciliation operator writes the job and audit records. The coordinator owns the shared endpoint admission record.

**What a decision writes.** The decision and the job change are one conditional transaction with a permanent `RECONCILIATION#<jobId>#<priorRevision>` audit row, so repeated or racing decisions can't grant multiple allowances. A `--provider-id` decision increments the job's revision and starts a new execution for that revision under its own `WORKFLOW#<jobId>#r<newRevision>` claim. An old execution exits on its next revision check. If the start's outcome is unknown, the CLI refuses with `WorkflowStartFailed` and the claim stays: see [Reconcile a workflow start](#reconcile-a-workflow-start). The provider ID, submission intent, spend accounting and reservations are preserved.

**Restart a held drain.** For a paused withdrawal with `grinderImageChanged` or `reviewHeld`, resolve any unknown submission through the applicable reconciliation checks first. To restart an interrupted drain, pass the recorded ID of any remaining unheld chunk to `--provider-id`. It can be an original paid submission's ID or one saved by reconciliation. The command uses the stored binding and starts a fresh audited polling revision even if Runpod has deleted the result. The withdrawal stays paused, and the new execution drains already paid work. Restoring the original image leaves the hold in force.

A replacement is allowed once per uncertain request, keyed by its `requestToken` in an immutable `RECONCILIATION_REQUEST#<jobId>#<requestToken>` audit row, recorded atomically with the job's `oneSubmissionAllowed` and the chunk's return to the pool. `/resume` requires the matching audited revision; the next paid submission sends the chunk once more with a new request token and clears the allowance. A later, separate uncertain submission in that withdrawal gets its own single replacement under the same checks. An image-held withdrawal records the `--not-submitted` decision and clears the unknown slot while keeping the hold and granting no replacement. Time accounting is never cleared or refunded.

`PollingNotAllowed` means the CLI's local mainnet setting or another polling prerequisite refused; it is not proof of the coordinator service's configuration. If the deployment is switched off after your check, the coordinator pauses the job with the attached provider ID preserved. A polling-start refusal prints its reason and exits non-zero, and an ID already saved stays attached: correct the prerequisite and rerun the same decision. Never submit a replacement as a workaround.

**More than one chunk.** The decision applies to the single chunk whose POST outcome is unknown; more than one unknown chunk is refused (`SingleUnknownSubmissionRequired`). A job whose in-flight work was recorded on another compute provider is refused (`RetiredProviderWork`). A job pinned to a release the deployment no longer registers is refused (`UnsupportedSolverRelease`): reconcile before the pin moves ([changing the pin](GRINDER.md#changing-the-pin-or-the-image)).

**Changing the endpoint.** Don't change the endpoint's image, GPU, workers or timeout, or `RUNPOD_ENDPOINT_ID`, while any withdrawal is `searching`, has an attached unfinished Runpod job, or is paused with an unknown submission. A slot's saved endpoint ID must match the configured one for polling and reconciliation.

## Re-pin a withdrawal to the deployment's grinder image

A withdrawal is held to the image of its first paid submission (`grinderImage`) and never submits on another. When that image produced nothing the withdrawal relies on, for example a broken image whose workers failed before taking any job, an operator can move the withdrawal to the image the deployment serves now with `scripts/repin-grinder-image.ts`:

```sh
npx tsx scripts/repin-grinder-image.ts OWNER JOB --operator OPERATOR --evidence audit://incident/reference
```

**Environment.** `RECORDS_COLLECTION=records`, `GOOGLE_CLOUD_PROJECT=qsb-app`, `SOLVER_RELEASE_ID`, `QSB_GRINDER_COMMIT`, `QSB_GRINDER_IMAGE` and `QSB_NETWORK=mainnet`, with the deployment's values: check them against the last deploy run's summary, and check that the Runpod endpoint runs that image. Missing values refuse before application imports or database reads. The CLI reads and writes the database with your own Application Default Credentials ([Operator session](#operator-session)). It never reads the Runpod key, submits, polls or cancels Runpod jobs, or starts a workflow.

**When it applies.** The CLI refuses, with a named reason and nothing written, unless all of these hold:

- the job is a paused PQB withdrawal (`JobNotPaused`, `PqbWithdrawalRequired`), with no retired provider work (`RetiredProviderWork`), no held CPU review (`ReviewHeld`), no unknown submission (`UnknownSubmissionPending`) and no replacement granted by reconciliation and not yet used (`ReplacementPending`);
- its paid work was all on Runpod (`ComputeProviderMismatch`) and none is left: no chunk on the job, with or without a Runpod job ID (`SubmissionsInFlight`). Let the paused ticks drain the chunks ([Draining a pause](#draining-a-pause)), and reconcile an unknown one first;
- no GPU result was ever recorded (`GpuResultRecorded`): no `grinderSha256`, no `solution`, stage `pinning` at attempt 0 with no `completedAttempts` and search epoch 0, and `computeSeconds` 0, so no unit was ever credited or relied upon;
- `grinderImage` is set (`GrinderImageNotRecorded`), `QSB_GRINDER_IMAGE` is an image reference by digest (`GrinderImageInvalid`), and they differ (`GrinderImageUnchanged`);
- the job's pin is valid for its vault and is the release the deployment serves (`SolverReleaseMismatch`, `SolverRuntimeMismatch`, `SolverNotServed` and the pin refusals), and the `QSB_GRINDER_COMMIT` you set is that release's grinder commit (`GrinderCommitMismatch`). This checks the value you give, as the coordinator checks its own setting; it doesn't prove which commit the image was built from, so take both values from the deployment and check the image's `io.starknet-innovation.qsb.pqb-commit` label ([GRINDER.md](GRINDER.md));
- the owner can resume it afterwards (`PauseNotResumable`): a pause that needs review for another reason, such as an exhausted search range, keeps that review.

**What it writes.** One conditional transaction, against the job version it read: the job with `grinderImage` set to `QSB_GRINDER_IMAGE`, `grinderImageChanged` cleared and its revision incremented, and a permanent create-only `REPIN#<jobId>#<priorRevision>` audit row with the old and new image, the operator, the evidence and the time. The withdrawal stays paused. An image-change pause becomes "Compute interrupted" (`phase.cause.kind` `compute_interrupted`); any other pause keeps its cause, with the image sentence replaced by that one. The owner resumes it through the normal `/resume`, which claims an active withdrawal slot when the owner limit is set and starts the workflow, and the coordinator submits on the new image after its usual provider, image, price and spend checks. The status stays `paused`, so no owner event or webhook is recorded. Spend accounting is untouched: the frozen price and cap (`gpuUsdPerHour`, `gpuCapSeconds`), `gpuBudgetReservedSeconds`, `ownerGpuChargedSeconds`, the owner's GPU budget and the outpoint reservations stay as they are, and the time reserved for the old image's submissions is never refunded. A job changed after the CLI read it, or a revision already re-pinned, refuses with `RepinConflict`. A second run refuses with `GrinderImageUnchanged`.

## Raise a withdrawal's GPU cap

A withdrawal's cap (`gpuCapSeconds`) is frozen with its price at its first paid submission, so a change of `maxJobUsd` never reaches a withdrawal that has started. When one paused at its cap ("GPU-time budget reached. Further GPU work needs a reviewed budget change.", `phase.cause.kind` `gpu_limit`), an operator can raise that one withdrawal's cap to a new USD amount, at most `maxRaisedJobUsd` (USD 300), with `scripts/raise-gpu-cap.ts`:

```sh
npx tsx scripts/raise-gpu-cap.ts OWNER JOB --max-usd 300 --operator OPERATOR --evidence audit://incident/reference
```

**Before raising.** Reservations are worst-case and never refunded, so the cap is reached well before Runpod has billed that much: compare the withdrawal's actual Runpod spend (the endpoint's billing, and the job's `usage`) with what it reserved, and check the search's stage and position (`stage`, `attempt`, `completedAttempts`) to judge whether the extra GPU time is likely to finish it. Record both in the evidence reference. The new cap is `floor(N / gpuUsdPerHour × 3600)` at the withdrawal's frozen price, not today's price.

**Environment.** `RECORDS_COLLECTION=records`, `GOOGLE_CLOUD_PROJECT=qsb-app` and `QSB_NETWORK=mainnet`. Missing values refuse before application imports or database reads. The CLI reads and writes the database with your own Application Default Credentials ([Operator session](#operator-session)). It never reads the Runpod key, submits, polls or cancels Runpod jobs, or starts a workflow.

**When it applies.** The CLI refuses, with a named reason and nothing written, unless all of these hold:

- `--max-usd` is a decimal amount with at most two decimal places (`MaxUsdInvalid`) and at most `maxRaisedJobUsd` (`MaxUsdAboveLimit`);
- the job is found under that owner (`JobNotFound`, `JobIdentityMismatch`) and paused (`JobNotPaused`), with no retired provider work (`RetiredProviderWork`), no held CPU review (`ReviewHeld`), no unknown submission (`UnknownSubmissionPending`) and no replacement granted by reconciliation and not yet used (`ReplacementPending`);
- no chunk is left on the job, with or without a Runpod job ID (`SubmissionsInFlight`). Let the paused ticks drain the chunks ([Draining a pause](#draining-a-pause));
- its pause is the per-withdrawal cap: a GPU-time pause whose reservations reached the cap, so one more submission's reservation would exceed it (`NotGpuCapPause`). An owner GPU budget pause ("Owner GPU-time budget reached") is refused, whatever the job has reserved: that budget is the deployment's `owner_max_gpu_seconds` ([Per-owner limits](#per-owner-limits)). Every other pause cause is refused too;
- its price and cap are frozen (`GpuPriceNotFrozen`) and valid, as the coordinator checks them, and its reservations are readable (`GpuAccountingInvalid`);
- the new cap is above the current one and covers at least one more submission's reservation (`RaiseTooSmall`);
- the owner can resume it afterwards (`PauseNotResumable`).

**What it writes.** One conditional transaction, against the job version it read: the job with `gpuCapSeconds` set to the new cap, `gpuCapRaisedUsd` set to the amount and its revision incremented, and a permanent create-only `CAPRAISE#<jobId>#<priorRevision>` audit row with the old and new cap, the previous raised amount if any, the new amount, the frozen price, the operator, the evidence and the time. It prints `{"outcome":"raised","fromCapSeconds":…,"toCapSeconds":…,"toUsd":…,"revision":…,"submitted":false}`. The withdrawal stays paused with its pause sentence, so no owner event or webhook is recorded. The owner resumes it through the normal `/resume`, and the coordinator submits against the raised cap after its usual provider, image, price and spend checks, pausing again at the raised cap. Nothing else changes: `gpuBudgetReservedSeconds`, `computeSeconds`, `ownerGpuChargedSeconds`, the owner's GPU budget row, the frozen price (`gpuUsdPerHour`) and the outpoint reservations stay as they are, and nothing reserved is refunded. An owner GPU budget, when set, still applies after the raise. A job changed after the CLI read it, or a revision already raised, refuses with `RaiseConflict`. A second run refuses with `NotGpuCapPause` until the withdrawal reaches its raised cap. The coordinator accepts a cap above what USD 100 buys only with a `gpuCapRaisedUsd` of at most USD 300 that buys it.

## Reconcile an uncertain withdrawal (TX#)

This is separate from GPU submission reconciliation. Never use the compute `--not-submitted` action for a signed withdrawal. Keep **the vault funding outpoint and any helper outpoint reserved** and tell the user to keep the helper UTXO, if any, unspent while the result is uncertain: spending it elsewhere makes the withdrawal unable to confirm. Never request another signature or accept replacement bytes for the vault. [EXACT-SUBMIT.md](EXACT-SUBMIT.md) describes how the intent binds the bytes.

1. Inspect `GET /api/transactions/:originalTxid/status` and its miner observation. Confirmation is established from the funding outpoint's actual spender and expected spend, not solely from the original txid. An unspent funding outpoint is not proof the miner never received the POST. Investigate a foreign-spend alert immediately; it is not a successful withdrawal.
2. In an [operator session](#operator-session), set `RECORDS_COLLECTION=records`, `GOOGLE_CLOUD_PROJECT=qsb-app` and `QSB_NETWORK=mainnet`, then run:

   ```sh
   npx tsx scripts/reconcile-withdrawal.ts OWNER JOB \
     --operator OPERATOR --evidence audit://incident/reference
   ```

   This command records a conditional observation of the existing original intent. It performs chain/miner GETs and OWNER-row database writes only: one Firestore transaction writing the `TX#` and `JOB#` rows and the owner's `EVENT#` row, then a read and write of the owner's `WEBHOOK#<owner>` / `WEBHOOKS` row to queue webhooks (they are sent by the API or coordinator, never from the operator's machine).
   It takes no transaction bytes, new signature, provider ID, retry or submit option. It checks owner and job identity, the exact signed-byte hash and the stored spend binding, then observes the funding outpoint and the original txid with the same status logic as the API, and saves the observation conditionally against both the intent and job versions. An alternate valid mined txid (a scriptSig re-encoding) is recorded separately; an alert exits non-zero. If a later observation no longer confirms a previously confirmed intent, it downgrades the job to submitted and clears its inclusion identifier, keeping the original txid, bytes and reservations. Miner status authentication, if the deployment uses it, comes from the service's configured runtime credential; don't paste keys into the command. If the session can't read the miner, that is not proof the miner never received the transaction.
3. An `uncertain` result stays locked. A saved POST acknowledgement may report `submitted`; only matching canonical chain inclusion reports `confirmed`. Unspent funding plus unknown miner status **does not permit another POST**. Any re-POST needs new explicit user approval and a separate reviewed operation; this CLI can't perform it.
4. Database-version conflicts and failed observations are safe to investigate and rerun, because the command never submits. Don't delete the `TX#` row, clear `job.txid`, release reservations or alter the original bytes to get around it. A spent or expired helper is a re-authorization question under #8, not permission to accept a different transaction.

The API service has a 120-second request timeout, the budget for a submit's chain reads, native check and miner POST ([EXACT-SUBMIT.md](EXACT-SUBMIT.md)). A caller that stops waiting doesn't stop a request already running or prove the miner never received the POST: treat it as uncertain and follow the steps above. Never retry the POST or reset its intent.

### Signed withdrawals that stay unconfirmed

A submitted withdrawal has revealed its one-time material. Until it is mined, its post-quantum margin is lower than before submission ([key custody](../KEY-CUSTODY.md#4-withdraw-sign-and-submit)), and the service never resends it. No alert watches this, so check daily for withdrawals submitted more than 24 hours ago and not confirmed:

1. **List them.** In an [operator session](#operator-session), from the repository root, under your Application Default Credentials. Each submission's intent (`OWNER#<owner>` / `TX#<txid>`) records when it was made, once; the job row's `updatedAt` also moves on resume and confirmation. The intent's own status isn't updated when the SDK's job status read sees a confirmation, so the snippet also checks the job:

   ```sh
   node --input-type=module -e '
     import { Firestore } from "@google-cloud/firestore";
     const before = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
     const records = new Firestore({ projectId: "qsb-app" }).collection("records");
     const rows = await records.where("sk", ">=", "TX#").where("sk", "<", "TX$").get();
     for (const doc of rows.docs) {
       const tx = JSON.parse(doc.get("body"));
       if (tx.kind !== "exact-withdrawal" || tx.createdAt >= before || tx.status === "confirmed") continue;
       const jobs = await records.where("pk", "==", tx.pk).where("sk", "==", "JOB#" + tx.jobId).get();
       const job = jobs.empty ? undefined : JSON.parse(jobs.docs[0].get("body")).job;
       if (job?.status === "confirmed") continue;
       console.log(tx.status === "conflict" ? "CONFLICT" : "unconfirmed",
         tx.pk.slice("OWNER#".length), tx.jobId, tx.txid, tx.status, tx.createdAt);
     }
   '
   ```

   It reads every intent row and prints public identifiers only, never the signed bytes. A line marked `CONFLICT` means another transaction spent the input: handle it under step 1 of [Reconcile an uncertain withdrawal](#reconcile-an-uncertain-withdrawal-tx) at once.
2. For each one, record an observation with `scripts/reconcile-withdrawal.ts OWNER JOB`, as in [the steps above](#reconcile-an-uncertain-withdrawal-tx). Don't resend or accept replacement bytes.
3. If MARA rejected it or does not show it, raise it with MARA with the txid only. Never forward the signed bytes to anyone else.
4. Tell the owner the withdrawal is stuck, that its signed transaction must stay private, and what MARA said.
5. Keep the signed bytes in the records only. Don't paste them into incident notes, tickets or chat.

## Reconcile a workflow start

The API (withdrawal creation and resume) and the reconcile CLI start a withdrawal's execution through `startWithdrawalWorkflow` (`server/workflow-start.ts`), at most once per job and revision. Workflows names its own executions, so the guard is a record: before it calls `createExecution`, the caller writes the claim `OWNER#<owner>` / `WORKFLOW#<jobId>#r<revision>`, create-only, with `jobId`, `revision`, `workflow` and `requestedAt`. A start that finds another request's claim starts nothing. If that claim records its execution, the start reports it as already started and logs `{"workflowStart": "already_started", "jobId": ..., "revision": ...}`. If it records none yet, the other request may still be starting it or about to release a refused start, so this one fails as a conflict the caller may retry (the API answers 409 `state_conflict`) and logs `{"workflowStart": "start_in_progress", ...}`; it never reports a start it can't see. The execution's argument carries the owner, job ID and revision only.

Every record write carries a random write ID on its document, outside the row. When a write fails, the store reads it back: a claim that landed with this request's ID is this request's own, whatever the failure said, so the request goes on to start the execution. A claim only ever means "already started" when another request wrote it.

- **Started.** The claim is updated with the execution's name (`execution`). If that update fails, the service logs `{"workflowStart": "record_failed"}`; the execution runs.
- **Refused.** When Workflows refuses the request without creating an execution (gRPC `INVALID_ARGUMENT`, `NOT_FOUND`, `PERMISSION_DENIED`, `RESOURCE_EXHAUSTED`, `FAILED_PRECONDITION` or `UNAUTHENTICATED`), the caller deletes the claim and the request fails, so a retry can start it. If that delete fails, the service logs `{"workflowStart": "release_failed"}` and the claim stays, as below.
- **Unknown.** Any other failure (a timeout, a dropped connection, an internal error) may have created an execution. The claim stays, with no `execution`, and the request fails: the API answers with a 5xx, and the reconcile CLI refuses with `WorkflowStartFailed`. A later start of that job and revision within five minutes of the claim's `requestedAt` fails as in progress (409, `start_in_progress`), since the first request may still be starting it. After that, a start that finds the claim with no `execution` fails too: it logs `{"severity": "WARNING", "workflowStart": "start_unconfirmed", "jobId": ..., "revision": ...}` and the API answers with a 5xx. So the withdrawal waits with nothing ticking, and every replay says so, until an operator reconciles the claim. A started execution whose name couldn't be recorded (`record_failed`) looks the same: check the executions before removing anything. A claim write whose outcome the store couldn't read back (`WriteOutcomeUnknown`, logged as `{"records": "write_outcome_unknown"}`) fails the request the same way, with or without a claim.

No tool reconciles a claim; it's a manual check, in an [operator session](#operator-session). The operator's records role (`qsbOperatorRecords`) reads and deletes documents but can't list the project's databases, which the Firestore console's data viewer may need, so read and delete the claim with the Firestore client, from the repository root, under your Application Default Credentials:

1. **Read the claim.** A row's document ID is its two keys, each URI-encoded, joined by `|`:

   ```sh
   node --input-type=module -e '
     import { Firestore } from "@google-cloud/firestore";
     const [pk, sk] = process.argv.slice(1);
     const ref = new Firestore({ projectId: "qsb-app" }).collection("records")
       .doc(encodeURIComponent(pk) + "|" + encodeURIComponent(sk));
     const doc = await ref.get();
     if (!doc.exists) console.log("no claim");
     else console.log(JSON.stringify({ version: doc.get("version"), body: JSON.parse(doc.get("body")),
       updateTime: `${doc.updateTime.seconds}.${doc.updateTime.nanoseconds}` }, null, 2));
   ' 'OWNER#<owner>' 'WORKFLOW#<jobId>#r<revision>'
   ```

   Check that its `version` is `0` and that its `body` has no `execution`, and note `requestedAt` and `updateTime`. A claim with an `execution` started: leave it.
2. **Look for the execution.** List the workflow's executions and read the argument of each one that started between `requestedAt` and a few minutes after:

   ```sh
   gcloud workflows executions list qsb-withdrawal --location europe-west2 --project qsb-app \
     --limit 200 --format 'table(name.basename(), state, startTime)'
   gcloud workflows executions describe <execution id> --workflow qsb-withdrawal --location europe-west2 \
     --project qsb-app --format 'value(argument)'
   ```

   An execution whose argument has this `jobId` and `revision` is the one the claim stands for. If `gcloud` refuses the listing, ask a project owner to run it.
3. **If an execution exists,** leave the claim: the withdrawal is running, or ran. Record the execution's name in the incident record.
4. **If none exists,** delete the claim, and only the claim: never a reservation or any other row. The delete applies only if the document is unchanged since step 1 (`updateTime`); if it fails with `FAILED_PRECONDITION`, start again from step 1.

   ```sh
   node --input-type=module -e '
     import { Firestore, Timestamp } from "@google-cloud/firestore";
     const [pk, sk, at] = process.argv.slice(1);
     if (!sk.startsWith("WORKFLOW#")) throw new Error("not a workflow claim");
     const [seconds, nanoseconds] = at.split(".").map(Number);
     await new Firestore({ projectId: "qsb-app" }).collection("records")
       .doc(encodeURIComponent(pk) + "|" + encodeURIComponent(sk))
       .delete({ lastUpdateTime: new Timestamp(seconds, nanoseconds) });
     console.log("deleted");
   ' 'OWNER#<owner>' 'WORKFLOW#<jobId>#r<revision>' '<updateTime from step 1>'
   ```

   Then start the withdrawal again the way it was first started:
   - revision 0, a creation: the owner sends `POST /api/jobs` again with the same manifest, its `idempotencyKey` included (the `Idempotency-Key` header plays no part for this route). The API finds the queued withdrawal by that key, checks the manifest's hash and starts it;
   - a resume: the owner pauses the withdrawal and resumes it, which starts the next revision under its own claim;
   - a reconciliation: rerun the same decision.

## Reserve the scripts of existing vaults

`POST /api/vaults` reserves each new vault's script (`SCRIPT#<scriptHash>`; [API](API.md#script-reservations)). A vault row without a reservation doesn't stop a second registration of its script until its first deposit write claims the reservation, or a payment to it shows on chain. `scripts/reserve-vault-scripts.ts` writes the missing reservations. A vault that has claimed its reservation with a deposit keeps it, whatever the ranking below: the backfill reports other rows on that script as its duplicates. Every vault row the deployment writes holds its reservation. Run the backfill when vault rows may lack one, such as rows restored or copied from elsewhere. Running it again is safe: a run that finds every row reserved writes nothing.

1. In an [operator session](#operator-session), set `RECORDS_COLLECTION=records`, `GOOGLE_CLOUD_PROJECT=qsb-app` and `QSB_NETWORK=mainnet`, then run it without options. It reads every vault row and reports what it would write, writing nothing:

   ```sh
   npx tsx scripts/reserve-vault-scripts.ts
   ```

2. Read the report: `vaults`, `reserved` (what `--apply` writes), `alreadyReserved`, and the vault ids in `duplicates`, `unreadable` and `unsettled`. Then run it again with `--apply`. It creates each missing reservation and never changes an existing one; of two rows sharing a script, it reserves the one whose deposit got furthest (confirmed or spent, then submitted, then none), then the one whose `createdAt` is earlier.
3. It exits non-zero when any of those three lists isn't empty, with or without `--apply`.
   - A duplicate is `{ vault, heldBy }`: a vault whose script the vault `heldBy` already holds, or, for two rows sharing a script, the row it reserves (or, without `--apply`, would reserve). Those are two vault records on one script, which must never both take a deposit. Once `heldBy` holds the reservation, the deposit routes refuse `vault` (`vault_script_registered`; [API](API.md#script-reservations)), but a deposit either vault already has stays. Check both vaults' funding with their owners before anything else, and don't delete or reassign a reservation to clear the report.
   - An unreadable row's `scriptHash` isn't the SHA-256 of its script, so it gets no reservation.
   - An unsettled vault's write met another write to the same reservation that hadn't committed, such as a registration of that script still in flight, or an earlier row on its script did. Run the tool again.

It reads the vault rows with one query and creates only `SCRIPT#` rows. Its report names vault ids, never owner addresses.

## Service fee

The optional USD 200 service fee is the user's choice. The webapp offers it as a checkbox on the deposit, and the SDK and CLI as `serviceFee: { maxSats, address? }` and `--service-fee <max sats> [--service-fee-address <address>]`; the address, when given, pins the fee address. The deposit then pays it as output 1. Nothing enforces it: an unpaid fee changes nothing, and nothing records whether a vault's deposit paid it. The fee address is the Cloud KMS key's P2WPKH address, the same for every payment, so payments to it are public and linkable on chain. The price is Coinbase's BTC-USD spot price, which each API instance reuses for a minute after a successful read; if Coinbase is down, `GET /v1/service-fee` answers 503 and the webapp offers to deposit without the fee.

**Turn it on or off.** See [terraform/README.md](../../terraform/README.md#service-fee-key): a project owner creates the key, then `service_fee_enabled` adds its public key to the API.

**Move what the fee address received.** A signer `ops/service-fee-key` named ([README](../../ops/service-fee-key/README.md)), a user with `roles/cloudkms.signer` on the key, runs the sweep with their own Application Default Credentials and the key version's resource name. With `service_fee_enabled`, Terraform grants each of `service_fee_signers` `roles/serviceusage.serviceUsageConsumer` on the project, which lets `set-quota-project` below work; signers get it only then:

```sh
gcloud auth application-default login
gcloud auth application-default set-quota-project qsb-app
export QSB_SERVICE_FEE_KEY_VERSION='projects/qsb-app/locations/europe-west2/keyRings/qsb/cryptoKeys/service-fee/cryptoKeyVersions/1'
npm run service-fee -- address
npm run service-fee -- sweep --to <destination> --fee-rate <sat/vB>
npm run service-fee -- sweep --to <destination> --fee-rate <sat/vB> --sign
```

- `address` prints the fee address, derived from the key version's public key.
- `sweep` reads the address's confirmed outputs from the chain API and plans one transaction moving all of them to the destination, less the miner fee. It signs nothing. It refuses a miner fee over 10% of the amount moved.
- `--sign` has Cloud KMS sign each input's SIGHASH_ALL digest, makes every signature low-S, checks it against the key, and prints the raw transaction and its txid. It broadcasts nothing: check the destination, amount and fee, then broadcast `rawTxHex` yourself (any node or public relay; it's a standard P2WPKH spend). The miner fee rate is the one given; there's no change output and no RBF bump, so pick a rate that confirms.

Don't disable or destroy the key version while the address holds funds: the key can't be exported, so the funds go with it.

## Operator session

Reconciliation, the grinder image re-pin and the script-reservation backfill run as one of `operator_members`, with your own Google account through Application Default Credentials. You sign in through the organisation's 2-step verification; no IAM condition of the stack checks it. Agents use the cached credentials and never handle the verification code. Terraform plans and applies don't run as an operator: they run from GitHub, or as a project owner ([terraform/README.md](../../terraform/README.md)).

An operator's records access (`qsbOperatorRecords`) is database-wide, since Firestore IAM can't be limited to some rows: it reads, queries, creates, updates and deletes every row, `SYSTEM#`, `OUTPOINT#` and `SCRIPT#` included. The reconcile, re-pin and cap-raise CLIs' exact-record, conditional-version and audit checks, and the store's refusal to change a reservation (`ReservationImmutable`), restrict what they do; IAM doesn't. Don't describe it as a least-privilege reconciliation identity, and don't edit rows by hand except as this runbook says. Operators can also start executions of the workflow (`roles/workflows.invoker`), read logs (`roles/logging.viewer`), bill their own sign-in's API calls to the project (`roles/serviceusage.serviceUsageConsumer`, which lets `gcloud auth application-default set-quota-project qsb-app` below work) and, with a GPU provider configured, read `qsb-runpod`.

Run the CLIs inside a subshell, to keep the settings out of the parent shell:

```sh
gcloud auth application-default login
gcloud auth application-default set-quota-project qsb-app
(
  set +x
  set -e
  export GOOGLE_CLOUD_PROJECT='qsb-app'
  export RECORDS_COLLECTION='records'
  export RUNPOD_ENDPOINT_ID='yourendpointid'
  export RUNPOD_API_KEY_SECRET='projects/qsb-app/secrets/qsb-runpod/versions/latest'
  export QSB_GRINDER_IMAGE='ghcr.io/starknet-innovation/qsb-app-grinder@sha256:<digest>'
  export WORKFLOW_NAME='projects/qsb-app/locations/europe-west2/workflows/qsb-withdrawal'
  export QSB_NETWORK='mainnet'
  # Set explicitly to the verified deployed switch; false refuses mainnet polling.
  export QSB_MAINNET_ENABLED='false'
  # Set explicitly to the deployed owner_max_active_jobs, or off when it is null.
  export QSB_OWNER_MAX_ACTIVE_JOBS='off'
  npx tsx scripts/reconcile-submission.ts OWNER JOB --provider-id PROVIDER_ID --operator OPERATOR --evidence audit://incident/reference
)
```

Use the deployment's values. The re-pin CLI also needs `SOLVER_RELEASE_ID` and `QSB_GRINDER_COMMIT` and doesn't use the Runpod or workflow settings ([Re-pin a withdrawal to the deployment's grinder image](#re-pin-a-withdrawal-to-the-deployments-grinder-image)). The GPU cap raise CLI needs only `GOOGLE_CLOUD_PROJECT`, `RECORDS_COLLECTION` and `QSB_NETWORK` ([Raise a withdrawal's GPU cap](#raise-a-withdrawals-gpu-cap)). The submission CLI reads the Runpod key itself with your credentials ([Reconcile an unknown GPU submission](#reconcile-an-unknown-gpu-submission)); never export the key into the shell. This example is not permission to attest non-submission, resume paid work or change a switch.

## Webhook signing secrets

Each owner's `WEBHOOK#<address>` / `WEBHOOKS` row holds the signing secret of each registered webhook in plaintext, because HMAC signing needs it (see [API.md](API.md)). Handle it as a credential:

- Readers: the API's service account, the coordinator role's (`qsbCoordinatorRecords` reads any row by key), the webhook dispatcher's when it is enabled (see [Scheduled webhook dispatcher](#scheduled-webhook-dispatcher)), the operators and project owners. Firestore IAM is database-wide, so none of them can be limited to other rows. The dispatcher's due-delivery query returns keys only, but its records role can read any whole row, secrets included.
- Backups: point-in-time recovery is on for the database, so a secret stays readable in the database's earlier versions for its 7-day recovery window. Deleting a webhook doesn't purge them. No scheduled backup or export is configured; treat any restore, backup or export as containing live secrets.
- Exports: any export or copy of the records must drop `hooks[].secret`. Never paste a `WEBHOOKS` row into an issue or log.
- Rotation: the owner deletes the webhook and registers it again.
- Not built: envelope encryption with Cloud KMS would keep plaintext secrets out of the database and its recovery window. It needs new Cloud KMS grants for every service that signs or seals: the API, the coordinator, and the dispatcher (decrypt to sign, encrypt to re-seal, and the key's `SecretBox` wired into the dispatcher's delivery). So it needs the project owners' heads-up first. Without the dispatcher's part, the dispatcher can't sign sealed webhooks: it defers their rows hourly in the queue, and only the API sends them.

## Scheduled webhook dispatcher

Queued webhook deliveries are sent at the end of API requests and coordinator ticks for the same owner. Once a withdrawal's last tick has run, a retry that falls due later waits for that owner's next activity. The dispatcher closes that gap: every 5 minutes a Cloud Scheduler job calls the private `qsb-webhooks` service (`server/webhook-dispatcher.ts`) with an OIDC token for its own service account. The service asks the due-delivery queue which owners have a delivery due and runs the same delivery round as the API and coordinator (`deliverDue`: SSRF checks, HMAC signing, leases, backoff, the failing state).

- **Queue.** Every write of a `WEBHOOKS` row sets `webhookQueue` and `webhookDueAt` from the row's own queue, and the store copies both to the document's top level in the same write, so the queue adds no request and can't disagree with the row. The dispatcher queries them through the composite index on (`webhookQueue`, `webhookDueAt`), which exists whatever the switch; unused, it costs next to nothing.
- **Bounds.** One run takes at most 50 owners, most overdue first, serves 4 at a time with up to 5 rounds of 10 deliveries each, and stops starting rounds after 40 seconds. Its handler budget is 55 seconds: the 40 seconds of rounds and a 15-second margin for the last write-back, after which the service ends its process. The service's request timeout is 120 seconds (the schedule's deadline 125), and it runs on at most one instance serving one request, with its CPU kept between requests. The schedule doesn't retry a failed run (`retry_count = 0`), since the next run finds the same due deliveries.
- **Stuck owners.** If an owner's row was due when its first round started but that round claims nothing, because it holds deliveries the dispatcher can't send, the dispatcher pushes the row back an hour in the queue (`webhookDeferredUntil`). It defers only the row version that round read, judged against the round's start, so a row another path rewrote meanwhile, or one that fell due during the round, isn't deferred. Such owners can't hold the head of every run's query and starve the others. Only the queue position moves; the API and coordinator still send the row's deliveries.
- **Isolation.** It runs no coordinator, API, payment or reconcile code: for `QSB_SERVICE=webhooks` the image's entry point loads only the dispatcher (`server/cloud-run.ts`). Its environment holds the records settings only: no mainnet, workflow, compute or credential setting. Its service account's role (`qsbWebhookRecords`) can query, read, create and update records, with no delete; Firestore IAM is database-wide, so only its code keeps it to `WEBHOOK#` rows. The schedule's service account may only invoke it.
- **Switch.** `webhook_dispatcher_enabled`, default `false`. Off, Terraform plans no dispatcher service, service accounts, invoker grant, schedule or alert.

The coordinator queues and delivers through the owner's `WEBHOOK#` row as part of every tick, whatever the switch. Reconciliation, run by an operator, queues the owner's webhooks the same way.

**Enable.** Set `webhook_dispatcher_enabled = true` in the tfvars, upload them and deploy. The plan adds the `qsb-webhooks` service, its service account and records grant, the `qsb-scheduler` service account and its invoker grant on the service, the schedule and the `qsb-webhooks errors` alert, and changes nothing else. Check the run's summary before approving.

**Check.** Within 10 minutes the `qsb-webhooks` service's logs show one `{"webhookDispatch": {...}}` line of counts per run and no errors, and `qsb-webhooks errors` stays quiet.

**Back out.** Set the switch to `false` and deploy. That removes the schedule, the service, the two service accounts and their grants. The index and the rows' queue fields stay and do nothing on their own; deliveries go back to requests and ticks only.

## Rollback

Revert `main` to an approved earlier commit through a reviewed PR and review the plan the deploy makes ([terraform/README.md](../../terraform/README.md#updates-and-rollback)). Roll back only to commits whose Terraform deploys this stack. A rollback never releases consumed commitments or reservations, never duplicates paid work, and doesn't authorize a spend. Don't roll back reservation semantics or replay old workflows without a reviewed reconciliation decision.
