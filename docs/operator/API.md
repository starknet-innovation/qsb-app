# API: operator and maintainer notes

How the server implements and operates the API that [API.md](../API.md) documents for clients. Paths here are as `createApp` registers them, under `/api`.

## Serving and prefixes

`createApp` in [`server/app.ts`](../../server/app.ts) is served on Cloud Run by [`server/cloud-run.ts`](../../server/cloud-run.ts), as the `qsb-api` service. It takes requests only through the global external Application Load Balancer that also serves the webapp at `https://qsbvault.app` (`terraform/web.tf`), which passes their headers through and sends `/v1/*` and `/api/*` to the API service, uncached.

`/v1` is the stable prefix and `/api` the compatibility alias, for browsers that still run a cached older bundle. The webapp builds every URL from `API_BASE_PATH` in [`src/lib/network.ts`](../../src/lib/network.ts) (#85). With `versionedAlias`, `createApp` rewrites a leading `/v1` segment to `/api` before routing, so a route is defined once and both prefixes share handlers and middleware: secure headers, `Cache-Control: no-store`, CORS, the body limit, sign-in and error mapping. Only the coordinator API opts in: the deployed app (`deployedApiApp`) and the local server (`server/local.ts`). `npm run dev`'s Vite proxy forwards both prefixes to the local server.

## Credentials and CORS

The webapp and the SDK send `X-Qsb-Authorization` ([`src/lib/session.ts`](../../src/lib/session.ts)). Only a bearer is read from `Authorization`. CORS allows both headers from the deployment's own origin, `https://<domain>` (`APP_ORIGIN`, which Terraform sets from its `domain` variable), and `https://starknet-innovation.github.io` (`CORS_EXTRA_ORIGINS` in `server/app.ts`). A sign-in challenge always names the deployment's own origin, whichever origin asked for it. Credentials travel in headers, never cookies, so CORS doesn't allow credentials.

## OpenAPI

[`docs/api/openapi.json`](../api/openapi.json) is generated; don't edit it by hand. After changing a route, a request schema or a code, regenerate it and commit the result:

```sh
npx vitest run tests/openapi-examples.test.ts -u
npm run openapi
```

The first command records the examples in [`docs/api/examples.json`](../api/examples.json): [`tests/openapi-examples.test.ts`](../../tests/openapi-examples.test.ts) drives `createApp` through one accepted exchange per route and response status, with the in-memory chain, miner and solver of `tests/sdk-fixture.ts`. Review the recorded file before committing it. The test fails when the file is stale or a route has no example. Random and test-only values are replaced by placeholders, long strings are cut (`shortenExample`), and a job shows only its documented fields. The addresses are of made-up key hashes, so nobody can hold their keys.

[`server/openapi.ts`](../../server/openapi.ts) holds the route registry. Request schemas are the zod objects the handlers parse ([`server/api-schemas.ts`](../../server/api-schemas.ts) and [`src/lib/model.ts`](../../src/lib/model.ts)). The `Idempotency-Key` header parameter and its error codes come from `idempotentPosts` in [`server/idempotency.ts`](../../server/idempotency.ts). [`tests/openapi.test.ts`](../../tests/openapi.test.ts) fails when the committed file is stale, when the deployed app serves a route the document lacks (or the reverse), or when a route's sign-in requirement differs from the server's. It also fails when an error site in [`tests/api-error-sites.json`](../../tests/api-error-sites.json) isn't listed: a route's own site for that route and status, and any other site by an error source in the registry that covers it, unless the registry records why it never reaches a response. The snapshot covers `server/app.ts` and every server module it imports, and each error class `app.onError` answers for. Which sources a route merges, that is which helpers it calls, is declared by hand.

## Error codes

[`server/api-errors.ts`](../../server/api-errors.ts) is the source of truth. It exports `apiErrorCodes` (each code and its meaning), the `ApiErrorCode` type and the `API_ERROR_CODES` list. [`tests/api-errors.test.ts`](../../tests/api-errors.test.ts) drives every code through `createApp`, checks that the table in [API.md](../API.md#errors) lists each one, checks that the OpenAPI document lists each status and code it drives, and pins each error site's status, code and message in `tests/api-error-sites.json`.

Provider failures map as follows. `chain_unavailable` is a 503, once every chain provider has failed: no answer (DNS, a refused connection, the 15-second timeout), a redirect (never followed) or an error status. `chain_error` is a 502 when the answer doesn't parse (a schema failure, a body that isn't JSON, transaction bytes that don't decode), and a 409 when it is too large or fails a check (another network, a hash mismatch, an inconsistent tip). `miner_unavailable` is a 503: the credential can't be read or was refused. `miner_request_failed` is a 502: no response, a timeout, an error status such as a 5xx or 429, or a malformed body. These 5xx bodies never carry the provider's validation `issues`. Their `error` is the generic `Unable to complete the request. Please retry.`, except for two 503s: a chain provider's error status returns `Chain lookup failed (<status>). Retry before signing.`, and a `MinerAuthenticationError` (the credential can't be read, the miner answers 401 or 403, or the credential is for another destination) returns that error's own message.

Errors produced in front of the app have no `code`: the load balancer's and Cloud Run's own, for example when no instance is free, the request times out or its container fails, and Hono's plain-text 404 for a route that doesn't exist.

## Per-owner limits

Three deployment switches limit one owner. Each is off when unset or empty. [`server/owner-limits.ts`](../../server/owner-limits.ts) implements them; the [runbook](OPERATIONAL-RUNBOOK.md#per-owner-limits) covers operating them, and [API.md](../API.md#per-owner-limits) what a client sees.

- **`QSB_OWNER_ALLOWLIST`** (Terraform `owner_allowlist`): the owners who may register a vault, deposit (`/fund`, `/fund/submit`, `/fund/signed`, `/fund/resubmit`), create or resume a withdrawal, or register a webhook. The coordinator pauses other owners' withdrawals.
- **`QSB_OWNER_MAX_ACTIVE_JOBS`** (Terraform `owner_max_active_jobs`): the most withdrawals one owner may have queued or searching.
- **`QSB_OWNER_MAX_GPU_SECONDS_PER_DAY`** (Terraform `owner_max_gpu_seconds_per_day`): GPU seconds one owner's withdrawals may reserve in one UTC day. Once today's budget can't cover another submission, `POST /api/jobs` refuses and the coordinator pauses the withdrawal until the owner resumes it, after midnight UTC.

A malformed value, including a GPU budget smaller than one submission's reservation, refuses these routes with 503 `owner_limits_invalid`, and `GET /api/config` then reports `ownerLimits: null`. The configuration route never returns the allowlist itself.

**`QSB_DEPLOYMENT_MAX_GPU_SECONDS_PER_DAY`** (Terraform `deployment_max_gpu_seconds_per_day`, coordinator only) is not an owner limit: it caps the GPU seconds all withdrawals together may reserve in one UTC day, one submission's reservation at a time. Once a day is full, new paid submissions wait for the next day and no route refuses anything. A malformed value pauses withdrawals at their next paid submission, like the per-job cap, instead of lifting the cap.

## Script reservations

Each registration writes a reservation row, `SCRIPT#<scriptHash>` / `RESERVATION` (the owner and the vault id), in the same transaction as the vault row, create-only. Of two registrations of one script, at once or not, at most one succeeds. The one that loses a race gets `vault_script_registered`, or `state_conflict` while the winner's transaction is still in flight; a retry is answered by what has committed by then. As for `OUTPOINT#` rows, the code only ever creates them: every store refuses an update or delete of a reservation (`ReservationImmutable` in `server/store.ts`). Firestore IAM can't limit that by row, so this is a property of the code, not of the API service account's permissions.

**Order of checks.** The chain is asked (Esplora's `/scripthash/<scriptHash>`, `funded_txo_count`) before another vault's reservation is reported, so a paid script gets `vault_script_paid` whether or not another vault here has it: the refusal doesn't tell anyone who sees a script on chain whether this deployment holds it. `vault_secrets_reused` comes last, against the signed-in owner's vaults registered by then; it isn't atomic with a concurrent registration.

**Chain lookups fail closed.** The two chain reads (the network check and the script) get 15 seconds together, so they can't push the route's answer past 30 seconds. A vault can't be funded without the chain API anyway, and registering a script that may already be paid could give it a second deposit.

**Repeats.** A repeat with the same owner and vault `id` gets 409 `state_conflict` without a chain lookup when its vault holds the script's reservation. A vault row without one gets the chain lookup and its answers first.

**Vaults whose script another vault reserved.** That can happen to a vault row without a reservation: a later registration of its script, the first deposit write of another vault row on that script, or the operator's backfill gives the reservation to another vault. The deposit routes (`/fund`, `/fund/submit`, `/fund/resubmit`, `/fund/signed`) refuse it before the request records or sends anything. `GET /api/vaults` lists it in `noDeposit` and not as `resendable`, and `GET /api/vaults/:id/funding` doesn't fall back to its stored signed deposit. Withdrawals aren't refused.

**Deposit writes are fenced.** Each write a deposit depends on (recording it, the write before a submission or a resend, an export of its signed bytes) goes in one transaction with the script's reservation: it checks that the vault still holds the reservation, or claims it when the script has none. If another vault reserves the script in between, the write fails and nothing is recorded or sent. The request gets `vault_script_registered`, or, when the reservation lands between the write's last read and its transaction, `state_conflict` for a fresh deposit or a recorded broadcast; a resend or an export reads the reservation again itself.

What this doesn't cover:

- A vault row without a `SCRIPT#` reservation wouldn't stop a second registration of its script until its first deposit write claimed one, or a payment to it showed on the chain API; a Slipstream deposit shows there once it's mined. Every vault row this deployment writes holds its reservation, and the operator's backfill writes any missing ones ([runbook](OPERATIONAL-RUNBOOK.md#reserve-the-scripts-of-existing-vaults)).
- A script registered on another deployment is refused here only once a payment to it shows on the chain API.
- An unreserved vault row's first deposit write claims its script even when another unreserved row on that script already has a deposit: the deposit routes don't ask the chain. The backfill reports such a pair.
- The reservation is for one exact script. HORS secrets reused in a different script (part of a state, or reordered) aren't refused by the server. The SDK refuses a public descriptor whose commitments a vault script of the signed-in address already pushes. The external manager must enforce one-time material uniqueness across all wallets and deployments.

## Stray payments

`GET /api/vaults/:id/funding` looks up the script's unspent outputs on the chain API (Esplora's `/scripthash/<scriptHash>/utxo`; a vault's `scriptHash` is the SHA-256 of its script, which is what Esplora indexes it by). It counts the confirmed outputs other than `funding`, and each time that count grows it records it on the vault row ([`server/stray-outputs.ts`](../../server/stray-outputs.ts)). Anyone can pay the script, so the record keeps a fixed size: the first 20 outputs by when they were first seen. An unconfirmed payment is flagged once it confirms. A failed lookup returns the record already flagged (or `null`), changes nothing and doesn't fail the request.

The API logs a `strayPayment` object, which raises the `<name>-stray-payments` alarm ([runbook](OPERATIONAL-RUNBOOK.md#stray-payments)). `POST /api/jobs` accepts only the recorded `funding` as the vault input, and exact submission binds the transaction to it.

The webapp calls this route on its own while it's open and on screen:

- A pending deposit is checked once a minute, once the tab has seen that deposit pending for five minutes, longer than a submission can run.
- Each funded or withdrawn vault is checked about once an hour, at most three a minute.
- A submitted withdrawal is checked with `GET /api/transactions/:id/status` once a minute.

In each browser, one tab per wallet does the checking, and none does while a transaction dialog is open. Other browsers and devices check on their own. This needs the browser's Web Locks API. Without it, the webapp checks only when the user presses "Check now", which every vault with a deposit has.

## Service fee

The deployment offers the fee when it has a fee key (`QSB_SERVICE_FEE_PUBLIC_KEY`, set by Terraform's `service_fee_enabled`). `GET /api/config` needs no price, so it answers while the price source is down. Each API instance reuses a successful Coinbase BTC-USD read for a minute, and `sats` is rounded up.

The address is the P2WPKH address of a Cloud KMS secp256k1 key, held in an HSM. The API holds only its public key and can't sign with it ([key custody](KEY-CUSTODY.md), [runbook](OPERATIONAL-RUNBOOK.md#service-fee)). The deposit routes read only output 0, so they treat a deposit with the fee like any other. The webapp and the SDK also refuse a quote at a price below 10,000 USD/BTC.

## Webhook delivery

- Deliveries are sent right after the change that caused them, from the request or coordinator step that made it, within a budget of a few seconds (API) or two seconds (coordinator). When a step has no time left to send, its deliveries are still queued.
- An API request that has already taken about 28 seconds skips this work, so it never holds a response past 30 seconds. A change it made outside a transaction can then be missing from the event log; the job and vault endpoints still show it.
- Retries and queued deliveries go out on later coordinator steps and later API calls for the owner's account. With the [scheduled dispatcher](OPERATIONAL-RUNBOOK.md#scheduled-webhook-dispatcher) they also go out within about five minutes of falling due, even when the account is idle.
- The host is resolved at registration and at every delivery, every address is checked, and the connection goes to the checked address. Private, loopback, link-local, CGNAT, unique-local, multicast and reserved addresses are refused.

## Idempotency records

Records are rows `OWNER#<owner>` / `IDEMPOTENCY#<route>#<key>`, holding the request hash, a lease, the settled response and `expiresAt` (copied to the Firestore field `expireAt`, the collection's TTL field).

The layer can only skip the handler; it never sends anything itself. Nothing is stored as final for a 4xx, a 5xx, or a 2xx whose `submission` or `status` is `"uncertain"`. Malformed JSON isn't stored either, and the key stays bound to that body. Each attempt leases the key for 150 seconds from its start, longer than the API service's 120-second request timeout. If it stops before its outcome is recorded, a retry after the lease reaches the handler, and the handler's own intent rules decide what happens: a deposit resend asks MARA first and sends only the stored bytes; a withdrawal with a stored intent is never resubmitted.

`POST /api/webhooks` and `POST /api/api-keys` don't take the header, because a record keeps the response body and their secrets must never be stored for a replay.

## Withdrawal ids

Creating and cancelling a withdrawal each write the same create-only row, `OWNER#<owner>` / `JOBID#<id>`, so at most one of them succeeds. `POST /api/jobs` writes it in the transaction that writes the job and its reservations. `POST /api/jobs/:id/cancel` writes it with `cancelledAt`, and it is kept for good, because the creation request may still arrive at any time. A job created before these rows existed has only its job row, which the cancel route also checks. When the two requests meet, either can get `state_conflict`, and a cancellation can get a 500 `internal_error` if the database aborts it; a repeat returns the final outcome. The cancel route ignores the mainnet switches and owner limits, since it only prevents a job.

## API keys

Keys are off unless the deployment sets `api_keys_enabled = true` (Terraform), which sets `QSB_API_KEYS_ENABLED=true` on the API service only. Turning it on needs the maintainer's explicit approval of third-party access, like the mainnet switches.

`routeScopes` in `server/scoped-keys.ts` is the single table of which scope each route needs. A request needs the scope of every route it matches. An authenticated route missing from the table is refused for API keys, and a test fails until it is added. The OpenAPI security requirements are derived from the same table. A bearer without a key's prefix isn't a key, so the request is unauthenticated (401 `auth_required`). A key whose stored record names another network is a 401 `network_mismatch`.

## Existing Config A vaults

A Config A vault (`config: "A"`) gets 409 `vault_not_served` from `POST /api/vaults`, `POST /api/vaults/:id/fund`, `/fund/submit`, `/fund/resubmit` and `GET /api/vaults/:id/fund/signed`, before anything is registered, recorded or sent, so no route sends, resends or hands out a deposit into one. `GET /api/vaults` never lists one as `resendable`, and `GET /api/vaults/:id/funding` doesn't fall back to its stored signed deposit: only the chain answers for it, as for a vault in `noDeposit`. A deposit a Config A vault already has, recorded or sent before this deployment, stays visible, and the funding route still checks it on the chain and records its confirmation. `POST /api/jobs` for a Config A vault gets 503 `solver_not_served` before any reservation, outpoint or GPU, is written.

## Withdrawal phase

A withdrawal's `phase` is the state the coordinator, resume and reconciliation follow; `status` is that phase's public status. Resume returns 409 `reconcile_required` when `phase.cause.unknownSubmission` is set, unless an operator has recorded that the POST was not submitted, and 409 `operator_review_required` when `operatorReview` is set or a hold (`reviewHeld`, `grinderImageChanged`, retired provider work) is set. A job with no `phase` is read the same way from its status, its holds and `error`. A deployment serves one solver release at a time ([app / grinder boundary](GRINDER.md#the-served-release)).

## Withdrawal GPU fields

- `gpuUsdPerHour` is Runpod's serverless price for one RTX 4090. `gpuCapSeconds` is the deployment's per-withdrawal USD cap (`maxJobUsd`), or `gpuCapRaisedUsd` after an operator raise, divided by that price. Each paid submission reserves a worker start-up, its execution timeout and the worker's idle wait after it (545 seconds), and none is refunded. What the cap doesn't cover is in the runbook's [spend cap](OPERATIONAL-RUNBOOK.md#spend-cap).
- `gpuCapRaisedUsd`: an operator can raise the cap of a withdrawal paused at it, with no chunk left, to at most `maxRaisedJobUsd`. A permanent `CAPRAISE#` audit row keeps the cap it replaced. The withdrawal stays paused until its owner resumes it, and its reservations are unchanged ([raise a withdrawal's GPU cap](OPERATIONAL-RUNBOOK.md#raise-a-withdrawals-gpu-cap)).
- `grinderImage`: recorded at the first paid submission and changed only by an operator re-pin, whose `REPIN#` audit row keeps the old image. A paid submission is made only while the deployment serves this image; otherwise the withdrawal pauses with nothing submitted, and resume refuses it until an operator has reviewed it. An operator can move a paused withdrawal on which the old image produced nothing (no chunk left and no GPU result recorded) to the deployment's image. An image-change pause then becomes "Compute interrupted"; any other pause keeps its cause, with the image sentence in `error` replaced by the "Compute interrupted" one. Resume then accepts it unless that cause still needs review.
- `grinderSha256`: the grinder binary's sha256 its first finished unit reported. A unit reporting another stops the tick for the operator.
- `reviewHeld`: set when a GPU unit returned candidates the CPU check didn't accept. The withdrawal stays paused, even if a later hit finishes its search, and the app never clears it: resume (409 `operator_review_required`), the solved result (404 `solved_result_unavailable`) and submission (`job_state_invalid`) are refused until an operator has reviewed it.
- `usage`: from each finished chunk's Runpod job record. `runMs` is Runpod's `executionTime`, and `queueMs` its `delayTime`: queueing, worker start and image pull. See [measured GPU usage](OPERATIONAL-RUNBOOK.md#measured-gpu-usage).
