# API

The server is a JSON HTTP API: `createApp` in [`server/app.ts`](../server/app.ts), served on Cloud Run by [`server/cloud-run.ts`](../server/cloud-run.ts). The API is non-custodial. Private keys, passphrases and unrevealed one-time material stay on the caller's side. Signed withdrawals disclose selected HORS preimages and, for PQB, selected menu signatures and an ECDSA co-signature with its public key or two native signatures. This page covers its prefixes, request headers, OpenAPI document, errors, per-owner limits, vault registration, stray payments, the optional service fee, idempotency, API keys, its event log and webhooks, vault protocols and a withdrawal's GPU fields.

## Prefixes

- `/v1` is the stable prefix, for integrators and the mainnet webapp. The webapp builds every API URL from `API_BASE_PATH` in [`src/lib/network.ts`](../src/lib/network.ts) (#85).
- `/api` serves the same routes and stays for compatibility: a browser may still run a bundle cached from before the move. The webapp calls `/v1`; QSB runs on mainnet only.

Both prefixes reach the same handlers and middleware: secure headers, `Cache-Control: no-store` on every answer (each one is current state, such as a wallet's confirmed outputs), CORS, the body limit, sign-in and error mapping. With `versionedAlias`, `createApp` rewrites a leading `/v1` segment to `/api` before routing, so a route is defined once. Only the coordinator API opts in: the deployed app (`deployedApiApp` in [`server/app.ts`](../server/app.ts), which `server/cloud-run.ts` serves) and the local server (`server/local.ts`). The load balancer sends `/v1/*` and `/api/*` to the API service, uncached (`terraform/web.tf`), and `npm run dev`'s Vite proxy forwards both to the local server.

## Request headers

The deployed API is the `qsb-api` Cloud Run service. It takes requests only through the global external Application Load Balancer that also serves the webapp at `https://qsbvault.app` (`terraform/web.tf`), which passes their headers through.

- **Credential.** Send a session token or an API key as `X-Qsb-Authorization: Bearer <credential>` or `Authorization: Bearer <credential>`. Only a bearer is read from `Authorization`. When both carry a bearer, `X-Qsb-Authorization` wins. The webapp and the SDK send `X-Qsb-Authorization` ([`src/lib/session.ts`](../src/lib/session.ts)), and CORS allows both headers.

CORS allows the deployment's own origin, `https://<domain>` (`APP_ORIGIN`, which Terraform sets from its `domain` variable), and `https://starknet-innovation.github.io` (`CORS_EXTRA_ORIGINS` in [`server/app.ts`](../server/app.ts)). A sign-in challenge always names the deployment's own origin, whichever origin asked for it. Credentials travel in headers, never cookies, so CORS doesn't allow credentials.

## OpenAPI

[`docs/api/openapi.json`](api/openapi.json) is the OpenAPI 3.1 document for the mainnet API: every route, its sign-in requirement, request and response schemas, and the error codes each route can return, by status. Its paths are relative to its two servers, `/v1` and the `/api` compatibility alias.

It's generated; don't edit it by hand. After changing a route, a request schema or a code, regenerate it and commit the result:

```sh
npm run openapi
```

[`server/openapi.ts`](../server/openapi.ts) holds the route registry. Request schemas are the zod objects the handlers parse ([`server/api-schemas.ts`](../server/api-schemas.ts) and [`src/lib/model.ts`](../src/lib/model.ts)). The `Idempotency-Key` header parameter and its error codes come from `idempotentPosts` in [`server/idempotency.ts`](../server/idempotency.ts). [`tests/openapi.test.ts`](../tests/openapi.test.ts) fails when the committed file is stale, when the deployed app (`deployedApiApp` in [`server/app.ts`](../server/app.ts)) serves a route the document lacks (or the reverse), or when a route's sign-in requirement differs from the server's. It also fails when an error site in [`tests/api-error-sites.json`](../tests/api-error-sites.json) isn't listed: a route's own site for that route and status, and any other site by an error source in the registry that covers it, unless the registry records why it never reaches a response. The snapshot covers `server/app.ts` and every server module it imports, and each error class `app.onError` answers for. Which sources a route merges, that is which helpers it calls, is declared by hand. [`tests/api-errors.test.ts`](../tests/api-errors.test.ts) also checks that the document lists each status and code it drives.

## Errors

Every error that `createApp` returns has a JSON body with a message and a code:

```json
{ "error": "Vault not found", "code": "vault_not_found" }
```

- `error` is for people. Its wording can change, so don't parse it.
- `code` is stable and machine-readable. Branch on it.
- Some errors add fields. `invalid_request` adds `issues`, each with a `path` and a `message`; a body that isn't valid JSON is one too. `operations_disabled` from `POST /api/vaults/:id/fund` adds the release `checks`.
- A code isn't tied to one HTTP status. For example, `vault_not_found` is a 404 from the vault routes and a 409 from deposit submission.
- A failed provider request is a 5xx. `chain_unavailable` is a 503: the chain provider gave no answer (DNS, a refused connection, the 15-second timeout), a redirect (never followed) or an error status. `miner_unavailable` is a 503: the miner credential can't be read or was refused. `miner_request_failed` is a 502: the miner gave no usable answer (no response, a timeout, an error status such as a 5xx or 429, or a malformed body). `chain_error` is a 502 when the chain provider's answer doesn't parse (a schema failure, a body that isn't JSON, transaction bytes that don't decode), and a 409 when the answer is too large or fails a check (another network, a hash mismatch, an inconsistent tip). These 5xx bodies never carry the provider's validation `issues`. Their `error` is the generic `Unable to complete the request. Please retry.`, except for two 503s: a chain provider's error status returns `chain_unavailable` with `Chain lookup failed (<status>). Retry before signing.`, and a `MinerAuthenticationError` (the deployment's miner credential can't be read, the miner answers 401 or 403, or the credential is for another destination) returns `miner_unavailable` with that error's message, such as `Miner API credential is unavailable. Contact the service operator.`
- `input_not_found` (a vout past its transaction's outputs) is a 409, like the other `input_*` codes. Its body has its own message, not the generic one: retrying the same outpoint can't succeed.
- On `POST /api/vaults/:id/fund/submit`, `…/fund/resubmit` and `POST /api/jobs/:id/submit`, a provider failure's 502 or 503 isn't a refusal. An earlier attempt may have reached the miner, so treat the outcome as uncertain. Keep the signed bytes: resend a deposit only as those bytes, and check a withdrawal's status instead of submitting it again. The SDK and the webapp do this; the SDK counts only a withdrawal's `submit_disabled`, the per-owner limit refusals and a deposit route's `vault_script_registered` or `vault_not_served` as final.

Errors produced in front of the app have no `code`. That includes errors from the load balancer and from Cloud Run, for example when no instance is free to take the request, or the request times out or its container fails, other non-JSON proxy errors, and Hono's plain-text 404 for a route that doesn't exist.

[`server/api-errors.ts`](../server/api-errors.ts) is the source of truth. It exports `apiErrorCodes` (each code and its meaning), the `ApiErrorCode` type and the `API_ERROR_CODES` list. [`tests/api-errors.test.ts`](../tests/api-errors.test.ts) drives every code through `createApp`, checks that this table lists each one, and pins each error site's status, code and message in [`tests/api-error-sites.json`](../tests/api-error-sites.json), across `server/app.ts` and the server modules it imports.

| Area | Codes |
|---|---|
| Request | `invalid_request`, `request_too_large`, `network_mismatch` |
| Sign-in | `auth_required`, `session_expired`, `challenge_expired`, `signature_invalid`, `app_origin_unavailable` |
| API keys | `api_key_invalid`, `api_key_revoked`, `api_key_not_allowed`, `api_key_scope_denied`, `api_key_limit_reached`, `api_key_not_found`, `api_keys_disabled` |
| Switches | `operations_disabled`, `submit_disabled` |
| Idempotency | `idempotency_conflict`, `idempotency_in_progress` |
| Owner limits | `owner_not_allowlisted`, `owner_active_withdrawal_limit`, `owner_gpu_budget_reached`, `owner_limits_invalid` |
| Vaults and deposits | `vault_invalid`, `vault_not_served`, `vault_script_registered`, `vault_script_paid`, `vault_secrets_reused`, `vault_not_found`, `vault_not_funded`, `vault_not_confirmed`, `funding_intent_exists`, `funding_transaction_invalid`, `signed_deposit_not_found` |
| Withdrawal jobs | `job_not_found`, `job_unsupported`, `job_state_invalid`, `withdrawal_invalid`, `withdrawal_cancelled`, `withdrawal_exists`, `solver_not_served`, `solved_result_unavailable`, `reconcile_required`, `operator_review_required` |
| Withdrawal submission | `intent_not_found`, `intent_conflict`, `exact_spend_mismatch`, `consensus_rejected`, `inclusion_check_failed` |
| Inputs | `input_not_found`, `input_mismatch`, `input_unconfirmed`, `input_spent` |
| Chain and miner | `chain_transaction_not_found`, `chain_unavailable`, `chain_error`, `miner_unavailable`, `miner_request_failed`, `miner_rate_unavailable` |
| Service fee | `service_fee_not_offered`, `service_fee_price_unavailable` |
| Webhooks | `webhook_url_invalid`, `webhook_url_forbidden`, `webhook_url_unresolvable`, `webhook_limit_reached`, `webhook_not_found` |
| General | `state_conflict`, `internal_error` |

In the browser client and the SDK ([`sdk/`](../sdk/README.md)), a failed request throws `ApiRequestError` ([`src/lib/session.ts`](../src/lib/session.ts)). It carries the `status`, and the `code` when the body has one. A failure whose body isn't a JSON object has no code.

## Per-owner limits

Three deployment switches limit what one owner, the signed-in wallet address, can do. Each is off when unset or empty, which keeps the default behaviour. They only add refusals, and a refusal writes nothing and starts nothing. [`server/owner-limits.ts`](../server/owner-limits.ts) implements them; the [runbook](OPERATIONAL-RUNBOOK.md#per-owner-limits) covers operating them.

- **`QSB_OWNER_ALLOWLIST`** (Terraform `owner_allowlist`): only listed owners may register a vault, deposit (`/fund`, `/fund/submit`, `/fund/signed`, `/fund/resubmit`), create or resume a withdrawal, or register a webhook; others get 403 `owner_not_allowlisted`. The coordinator pauses other owners' withdrawals.
- **`QSB_OWNER_MAX_ACTIVE_JOBS`** (Terraform `owner_max_active_jobs`): the most withdrawals one owner may have queued or searching. Pausing frees a slot, and resume claims one again. Over the limit, `POST /api/jobs` and `POST /api/jobs/:id/resume` return 429 `owner_active_withdrawal_limit`.
- **`QSB_OWNER_MAX_GPU_SECONDS`** (Terraform `owner_max_gpu_seconds`): GPU seconds reserved across all of one owner's withdrawals. Once it can't cover another submission, `POST /api/jobs` returns 429 `owner_gpu_budget_reached`, and the coordinator pauses the withdrawal.

A malformed value, including a GPU budget smaller than one submission's reservation, refuses these routes with 503 `owner_limits_invalid`, and `GET /api/config` then reports `ownerLimits: null`. A creation or resume that races another for the last slot, or a creation that races for the last of the GPU budget, gets 409 `state_conflict` and writes nothing.

Sign-in, reads, cancel and pause stay open, and so does `POST /api/jobs/:id/submit`: it sends the owner's own solved withdrawal and uses no GPU. Replaying an `idempotencyKey` returns the existing job and takes no slot.

`GET /api/config` reports `ownerLimits`: `allowlist` (whether one is set), `allowlisted` (the caller's standing, from its session or API key, or `null` without either or without an allowlist), `maxActiveJobs` and `maxGpuSeconds`. It never returns the list.

## Vault registration

`POST /api/vaults` registers the public record of a vault the client generated. A script belongs to one vault and takes one deposit, so the server reserves each vault's script on the deployment, under any address. It refuses a script that isn't new, and then writes nothing:

- **409 `vault_script_paid`**: the chain API reports an output paying the script, confirmed or in the mempool, spent or not (Esplora's `/scripthash/<scriptHash>`, `funded_txo_count`). This covers a script used outside this deployment, and a paid vault row here that has no reservation. The chain is asked before another vault's reservation is reported, so a paid script gets this code whether or not another vault here has it: the refusal doesn't tell anyone who sees a script on chain whether this deployment holds it.
- **409 `vault_script_registered`**: another vault on this deployment already has this script. Each registration writes a reservation row, `SCRIPT#<scriptHash>` / `RESERVATION` (the owner and the vault id), in the same transaction as the vault row, create-only. Of two registrations of one script, at once or not, at most one succeeds. The one that loses a race gets `vault_script_registered`, or `state_conflict` while the winner's transaction is still in flight; a retry is answered by what has committed by then: `vault_script_registered` (or `vault_script_paid`) once the winner has, and a new registration if the winner was cancelled too. The message never names the other vault or its address. As for `OUTPOINT#` rows, the code only ever creates them: every store refuses an update or delete of a reservation (`ReservationImmutable` in `server/store.ts`). Firestore IAM can't limit that by row, so this is a property of the code, not of the API service account's permissions.
- **409 `vault_secrets_reused`**: a PQB vault whose script pushes a HORS commitment that another of the same owner's PQB vaults already pushes. One seed gives the same HORS secrets and default co-signature key under every construction, so registering it under another construction would be a second script spending the same one-time material. Nothing is written. It is checked after `vault_script_paid` and `vault_script_registered`, against the signed-in owner's vaults registered by then; it isn't atomic with a concurrent registration. Across wallets, the custody manager must prevent reuse.
- **A failed chain lookup refuses too** (503 `chain_unavailable`, or `chain_error`), and nothing is written; retry later. Its two chain reads (the network check and the script) get 15 seconds together, and a slower answer is a 503 `chain_unavailable`, so the chain reads can't push this route's answer past 30 seconds. The check fails closed: a vault can't be funded without the chain API anyway (`/payment-utxos`, `/payment-input`), and registering a script that may already be paid could give it a second deposit.

A repeat of a request that succeeded (same owner, same vault `id`) gets 409 `state_conflict` without a chain lookup when its vault holds the script's reservation. A vault row without one gets the chain lookup and its answers first. Within 24 hours, a repeat that sends the first request's `Idempotency-Key` gets the 201 replayed instead.

A vault whose script another vault's reservation holds takes no deposit. That can happen to a vault row without a reservation: a later registration of its script, the first deposit write of another vault row on that script, or the operator's backfill gives the reservation to another vault. `POST /api/vaults/:id/fund`, `/fund/submit`, `/fund/resubmit` and `GET /api/vaults/:id/fund/signed` refuse it with 409 `vault_script_registered` before the request records or sends anything, and resending gets the same answer. `GET /api/vaults` lists it in `noDeposit`, so clients refuse before anything is signed, and not as `resendable`. `GET /api/vaults/:id/funding` doesn't fall back to its stored signed deposit: only the chain answers for it. Withdrawals aren't refused, so a deposit such a vault already has stays withdrawable. A vault row with no reservation for its script isn't refused.

Each write a deposit depends on (recording it, the write before a submission or a resend, an export of its signed bytes) goes in one transaction with the script's reservation: it checks that the vault still holds the reservation, or claims it when the script has none. So a registration or backfill that reserves the script for another vault in between makes that write fail, and nothing is recorded or sent. The request gets 409 `vault_script_registered`, or, when the reservation lands in the instant between the write's last read and its transaction, 409 `state_conflict` for a fresh deposit or a recorded broadcast, whose retry then gets `vault_script_registered`; a resend or an export reads the reservation again itself. A vault row without a reservation gets one with its first deposit write. Every vault row on this deployment holds its script's reservation.

What this doesn't cover:
- A vault row without a `SCRIPT#` reservation wouldn't stop a second registration of its script until its first deposit write claimed one, or a payment to it showed on the chain API (`vault_script_paid`); a Slipstream deposit shows there once it's mined. The operator's backfill writes any missing reservations ([runbook](OPERATIONAL-RUNBOOK.md#reserve-the-scripts-of-existing-vaults)).
- A script registered on another deployment is refused here only once a payment to it shows on the chain API.
- An unreserved vault row's first deposit write claims its script even when another unreserved row on that script already has a deposit: the deposit routes don't ask the chain. The backfill reports such a pair.
- The reservation is for one exact script. HORS secrets reused in a different script (part of a state, or reordered) aren't refused by the server. The SDK refuses a public descriptor whose commitments a vault script of the signed-in address already pushes. The external manager must enforce one-time material uniqueness across all wallets and deployments ([SDK](../sdk/README.md#pqb-external-custody)).

## Listing vaults

A vault record is about 43 KB, mostly its public state, so an owner with many vaults should page or read one:
- `GET /api/vaults?limit=<1-100>&after=<cursor>` returns one page in vault-id order, with `next`: pass it as `after` until it is `null`. The default page is 50 when only `after` is given. A vault registered while you page can be missed if its id sorts before the cursor.
- `GET /api/vaults?id=<vault id>` returns that vault alone in `vaults`, or an empty list. It can't be combined with `limit` or `after`.
- Without parameters it returns every vault and no `next`.

`resendable`, `noDeposit` and `strayPayments` cover the vaults in the response. The SDK's `vaults.list()` reads page by page, and its other calls read only their own vault, except `vaults.create`, which compares the new vault with every existing one.

## Stray payments

A vault takes exactly one deposit, its recorded `funding`. Someone can still pay the vault's script from outside the app. `GET /api/vaults/:id/funding` looks up the script's unspent outputs on the chain API (Esplora's `/scripthash/<scriptHash>/utxo`; a vault's `scriptHash` is the SHA-256 of its script, which is what Esplora indexes it by). It counts the confirmed outputs other than `funding`, and each time that count grows it records it on the vault row ([`server/stray-outputs.ts`](../server/stray-outputs.ts)):

- The response's `strayPayments`, and `GET /api/vaults`'s `strayPayments` (one per flagged vault), give `{ vaultId, count, sats, outputs }`. `count` and `sats` cover every such output; `outputs` lists the first 20 by when they were first seen, each as `{ txid, vout, value, firstSeenAt }`. Anyone can pay the script, so the record keeps a fixed size however many outputs arrive.
- A `deposit.stray_payment` event, with status `stray_payment`, goes to the owner's event log and webhooks.
- The API logs a `strayPayment` object for the operator, which raises the `<name>-stray-payments` alarm ([runbook](OPERATIONAL-RUNBOOK.md#stray-payments)).

A withdrawal never spends a stray output: `POST /api/jobs` accepts only the recorded `funding` as the vault input, and exact submission binds the transaction to it. The app offers no way to recover one. An unconfirmed payment is flagged once it confirms. A failed lookup returns the record already flagged (or `null`), changes nothing and doesn't fail the request.

The webapp calls this route on its own while it's open and on screen:
- A pending deposit is checked once a minute, once the tab has seen that deposit pending for five minutes, longer than a submission can run.
- Each funded or withdrawn vault is checked about once an hour, at most three a minute.
- A submitted withdrawal is checked with `GET /api/transactions/:id/status` once a minute.

In each browser, one tab per wallet does the checking, and none does while a transaction dialog is open. Other browsers and devices check on their own. This needs the browser's Web Locks API. Without it, the webapp checks only when the user presses "Check now", which every vault with a deposit has.

## Miner rates

`GET /api/rates` returns MARA Slipstream's current quote: the rates `market_rate` (the mempool priority rate), `submit_fee_rate` (MARA's absolute floor), `slipstream_rate` and `effective_rate`, in sat/vB, and `multiplier`, `discounted_multiplier` and `multiplier_discount_percent`. When MARA can't be read it's 503 `miner_rate_unavailable`. The webapp and the SDK accept a deposit or withdrawal rate only at or above the higher of `slipstream_rate` and `submit_fee_rate`. They submit nothing while the quote lacks a positive `slipstream_rate` or a valid `submit_fee_rate`. `market_rate` isn't a minimum for a Slipstream submission.

## Service fee

A deployment may offer an optional, fixed USD 200 service fee, paid in BTC. Paying it is the user's choice: nothing in the API requires it or checks it, and every route works the same without it.

- `GET /api/config` reports `serviceFeeAddress`: the fee's address when the deployment has a fee key (`QSB_SERVICE_FEE_PUBLIC_KEY`, set by Terraform's `service_fee_enabled`), otherwise null. It needs no price, so it answers while the price source is down.
- `GET /api/service-fee` needs no sign-in. It returns `usd` (200), `btcUsd` (the Coinbase BTC-USD spot price; each API instance reuses a successful read for a minute), `source` (`coinbase`), `sats` (200 USD at that price, rounded up), `address` and `quotedAt` (when the price was read). Without a fee key it's 404 `service_fee_not_offered`; when the price can't be read, 503 `service_fee_price_unavailable`.
- The address is the P2WPKH address of a Cloud KMS secp256k1 key, held in an HSM. The API holds only its public key and can't sign with it ([key custody](KEY-CUSTODY.md), [runbook](OPERATIONAL-RUNBOOK.md#service-fee)).
- A user who opts in adds the fee to the vault's one deposit as output 1, after the vault's output 0 and before any change, on top of the vault amount. The deposit routes read only output 0, so they treat a deposit with the fee like any other. The webapp and the SDK check that a quote's `sats` is the fee at its own `btcUsd`, at a price of at least 10,000 USD/BTC, and that it pays the configured `serviceFeeAddress` before they add it; the SDK also refuses a quote above the caller's `maxSats`.

## Events and webhooks

Withdrawals take hours. Instead of polling each job, read your account's event log, and optionally register webhooks that tell you when to read it. `GET /events` and `GET /webhooks` take a wallet session or an API key with the `read` scope. Registering and deleting a webhook take a wallet session only: registration returns the signing secret and decides where your notifications go.

### Event types

| Type | When |
|---|---|
| `withdrawal.queued` | A withdrawal is created, resumed, or moves to its next search stage. |
| `withdrawal.searching` | GPU search starts for a stage. |
| `withdrawal.paused` | The search stops: paused by you, by the deployment, or waiting on an operator. |
| `withdrawal.failed` | The withdrawal can't continue. |
| `withdrawal.awaiting_authorization` | The solution is verified; assemble and approve the withdrawal. |
| `withdrawal.submitted` | The signed withdrawal is recorded for the miner. |
| `withdrawal.confirmed` | The withdrawal is confirmed on chain. |
| `deposit.submitted` | A deposit is recorded as sent, and not yet confirmed. |
| `deposit.confirmed` | The deposit is confirmed. |
| `deposit.spent` | The vault's deposit was spent by its withdrawal. |
| `deposit.stray_payment` | A confirmed payment reached the vault's script outside its one deposit ([stray payments](#stray-payments)). |
| `deposit.dropped` | The miner doesn't have the deposit. Either it refused a new deposit (the vault is unfunded again), or a resend found it no longer had a submitted deposit and the resend wasn't accepted (the vault stays submitted; resend or contact the operator). |

An event is thin: identifiers and statuses, never transaction bytes, scripts or anything secret.

```json
{ "id": "evt_…", "type": "withdrawal.awaiting_authorization", "subjectId": "<job id>", "status": "awaiting_authorization", "stage": "verification", "at": "2026-09-29T12:00:00.000Z" }
```

`subjectId` is the job id for `withdrawal.*` and the vault id for `deposit.*`. `stage` is on withdrawal events only. Read details from `GET /api/jobs/:id/status` or `GET /api/vaults`.

### Pull: `GET /api/events?after=<cursor>&limit=<1-100>`

Returns `{ events, next, hasMore }`, oldest first. Keep `next` and pass it as `after` on the next call; without `after` you get everything retained. Events are kept for 30 days, and are listed once they are 10 seconds old, so in normal operation a write still in flight can't land behind your cursor. The log is the record: a webhook only tells you to read it.

### Webhooks

- `POST /api/webhooks` with `{ "url": "https://…", "events": ["withdrawal.awaiting_authorization"] }` (omit `events` for all types) returns `{ webhook, secret }`. **The secret is shown only in this response.** At most 5 per account. The service keeps the secret to sign deliveries, and it stays in the service's database backups for up to 35 days after you delete the webhook. To rotate it, delete the webhook and register it again.
- `GET /api/webhooks` lists them, with `status` (`active` or `failing`), `failures`, `pending`, and the last delivery and failure. Never the secret.
- `POST /api/webhooks/:id/delete` removes one and its queued deliveries.

URLs must be `https` on port 443, without credentials, on a public host name or address. Private, loopback, link-local, CGNAT, unique-local, multicast and reserved addresses are refused, at registration and again at every delivery: the host is resolved, every address is checked, and the connection goes to the checked address. Redirects are not followed.

Each delivery is a `POST` of one event as JSON (described under `webhooks` in [`openapi.json`](api/openapi.json)), with:

- `QSB-Event-Id`: the event id. Use it to drop duplicates.
- `QSB-Signature: t=<unix seconds>,v1=<hex>`: HMAC-SHA256 with your secret over `<t>.<raw body>`.

Verify the raw body before parsing it:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(secret: string, header: string, rawBody: string, toleranceSeconds = 300) {
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
  if (!match) return false;
  const [, t, v1] = match;
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}
```

Answer with any 2xx within 1 second; slower answers can time out, and the response body is ignored.

### Delivery and retries

At least once, best effort; **the pull endpoint is authoritative**.

- Deliveries are sent right after the change that caused them, from the request or coordinator step that made it, within a budget of a few seconds (API) or two seconds (coordinator). When a step has no time left to send, its deliveries are still queued. An API request that has already taken about 28 seconds skips this work, so it never holds a response past 30 seconds. A change it made outside a transaction can then be missing from the event log; the job and vault endpoints still show it. Retries and queued deliveries go out on later coordinator steps and later API calls for your account. Where the deployment runs the scheduled dispatcher, they also go out within about five minutes of falling due, even when your account is idle; without it, an idle account's deliveries wait for its next activity.
- After a failed attempt the webhook waits 30 s, 2 min, 10 min, 30 min, 1 h, 2 h, then 4 h between tries. An event is dropped after 8 failed attempts, and a webhook that fails 8 times in a row is marked `failing` and gets no more deliveries: delete it and register it again.
- Up to 100 deliveries wait per account; past that the oldest are dropped.
- Deliveries can arrive out of order or more than once. Use `at`, `QSB-Event-Id` and the pull endpoint to reconcile.

## Idempotency-Key

These POSTs accept an optional `Idempotency-Key` header, 8 to 128 characters from `A-Z a-z 0-9 _ -`:

- `/vaults`
- `/vaults/:id/fund`
- `/vaults/:id/fund/submit`
- `/vaults/:id/fund/resubmit`
- `/jobs/:id/submit`
- `/jobs/:id/pause`
- `/jobs/:id/resume`

`POST /jobs` keeps the manifest's `idempotencyKey`, and its reuse for a different withdrawal is also `idempotency_conflict`. The stored manifest is the request with `funding.txid` and any `helper.txid` lowercased, however the request spelled them; the response `manifest`, its `manifestHash` and the replay comparison all cover that stored form, so hash the lowercase manifest when comparing (the SDK sends lowercase already). A replay that arrives while the first request is still starting the withdrawal's search gets 409 `state_conflict`: retry it a little later. Other routes ignore the header. That includes `POST /webhooks`: its response carries the webhook's signing secret, which is never stored for a replay, so a retried registration registers a second webhook. List and delete the extra one.

**Cancelling an uncreated withdrawal.** When the outcome of `POST /jobs` is unknown, `POST /jobs/:id/cancel` with that `idempotencyKey` settles it. Ids are matched exactly, letter case included. If the job exists, the answer is 409 `withdrawal_exists` and nothing changes: replay `POST /jobs` or resume the job. Otherwise the answer is `{ "id": …, "cancelled": true }`, and no job can ever be created with that id: the original request, even one still on its way, gets 409 `withdrawal_cancelled` (or `state_conflict` if the two meet, and `withdrawal_cancelled` on a retry). Creation and cancellation each write the same create-only row, `OWNER#<owner>` / `JOBID#<id>`, creation in the transaction that writes the job and its reservations, so at most one of them succeeds. The row is kept for good. When they meet, the cancellation can also get `state_conflict`, or a 500 `internal_error` if the database aborts it. Repeat any cancellation that got no answer or one of these: it changes nothing twice, and returns the final outcome. The route ignores the mainnet switches and owner limits, since it only prevents a job. A created job, whatever its status, keeps its vault outpoint reserved and can't be cancelled.

A key names one attempt. It belongs to one owner and one route, and for 24 hours it is bound to its first request's path and body. A retry with the same key gets:

- **the same request, after a 2xx that settled the outcome**, including a deposit MARA refused (`submission: "rejected"`): the stored status and body, with `Idempotency-Replayed: true`. The handler doesn't run.
- **the same request, while the first is still running**: 409 `idempotency_in_progress`, with `Retry-After`.
- **the same request, after an error or an `"uncertain"` outcome, or once the lease of a request that never finished runs out**: the handler runs again, as it would for a retry without the header.
- **a different path or body**: 409 `idempotency_conflict`.

A malformed key gets 400 `invalid_request`. Malformed JSON is a 4xx like any other: it isn't stored, and the key stays bound to that body. Without the header, nothing changes.

A replay is the first attempt's result, not the current state, and may be stale. Read current state from the GET routes. The bodies of `fund/resubmit`, `pause` and `resume` are empty, so a reused key always matches the first request. A new attempt, such as a resend after MARA dropped a deposit, a second pause or a second resume, needs a new key.

**Submit safety.** The layer can only skip the handler; it never sends anything itself. Nothing is stored as final for a 4xx, a 5xx, or a 2xx whose `submission` or `status` is `"uncertain"`. Each attempt leases the key for 150 seconds from its start, longer than the API service's 120-second request timeout. If it stops before its outcome is recorded, a retry after the lease reaches the handler, and the handler's own intent rules decide what happens: a deposit resend asks MARA first and sends only the stored bytes; a withdrawal with a stored intent is never resubmitted.

Records are rows `OWNER#<owner>` / `IDEMPOTENCY#<route>#<key>`, holding the request hash, a lease, the settled response and `expiresAt` (copied to the Firestore field `expireAt`, the collection's TTL field).

## API keys

A BIP-322 wallet sign-in (`POST /api/auth/challenge`, then `/api/auth/verify`)
remains the root of identity. Its 1-hour session token can mint API keys that act
for the same owner address:

- `POST /api/api-keys` with `{ "name", "scopes", "expiresInDays"? }` returns
  `{ key, apiKey }`. The key is shown once. Only its SHA-256 is stored.
- `GET /api/api-keys` lists metadata: id, name, scopes, network, createdAt,
  expiresAt, revokedAt and status (`active`, `expired` or `revoked`).
- `POST /api/api-keys/:id/revoke` revokes the key at once.

Keys are off unless the deployment sets `api_keys_enabled = true` (Terraform),
which sets `QSB_API_KEYS_ENABLED=true` on the API service only. Turning it on
needs the maintainer's explicit approval of third-party access, like the mainnet
switches. While it's off, minting and every well-formed key get 503
`api_keys_disabled`; sessions can still list and revoke keys. `GET /api/config`
reports `apiKeysEnabled`. A key acts for its owner, so the per-owner limits,
including the allowlist, apply to it as to the owner's session.

These three routes take a wallet session only. An API key cannot mint, list or
revoke keys. They don't take `Idempotency-Key`: its records keep the response
body, and a minted key must never be stored. If a mint's response is lost, mint
again and revoke the key you didn't receive.

Send a key as `X-Qsb-Authorization: Bearer qsb_mainnet_<43 base64url characters>` ([request headers](#request-headers)).
A bearer with any other prefix isn't a key, so the request is unauthenticated
(401 `auth_required`). Expiry is required: 30 days by default, 90 at most. An owner can have at most 10 active keys.

### Scopes

- `read`: every authenticated `GET` except `/api/api-keys`, plus `POST /api/payment-input` (a chain lookup that writes nothing).
- `vaults`: `POST /api/vaults`, `POST /api/vaults/:id/fund`, `/fund/submit`, `/fund/resubmit`.
- `withdrawals`: `POST /api/jobs`, `POST /api/jobs/:id/cancel`, `/pause`, `/resume`.
- `submit`: `POST /api/jobs/:id/submit`.

`routeScopes` in `server/scoped-keys.ts` is the single table. A request needs
the scope of every route it matches. An authenticated route missing from the
table is refused for API keys, and a test fails until it is added. In the OpenAPI
document, each operation that takes a key has an `apiKey` security requirement
naming its scope, derived from the same table.

### Refusals

Key refusals use the API keys codes in the table above: unknown, expired and
revoked keys are 401, and so is a key whose stored record names another
network (`network_mismatch`),
session-only or unmapped routes and missing scopes are 403, the active-key cap
is 409, revoking an unknown key is 404, and keys switched off are 503.

## Vault protocols

The deployment serves PQB vaults only. `POST /vaults` takes `config: "PQB"`, with a matching `configuration.protocol` and pinned generator commit. PQB public state includes the script, dummy-signature table, curve-point menus and construction version after v0. For v1, an optional [external signing policy](PQB.md#external-ecdsa-signing) in `publicStateJson` supplies the three sorted native public keys or the MPC group public key. The policy must match the script. Partial signatures and MPC shares stay outside the service. The seed and menu scalars are never request fields. Its ordered dummy-signature table must match the canonical shared-table layout in its locking script; reordered or mutated entries are refused.

A Config A vault (`config: "A"`) gets 409 `vault_not_served` from `POST /vaults`, `POST /vaults/:id/fund`, `POST /vaults/:id/fund/submit`, `POST /vaults/:id/fund/resubmit` and `GET /vaults/:id/fund/signed`, before anything is registered, recorded or sent, so no route sends, resends or hands out a deposit into one. `GET /vaults` never lists one as `resendable`, and `GET /vaults/:id/funding` doesn't fall back to its stored signed deposit: only the chain answers for it, as for a vault in `noDeposit`. A deposit a Config A vault already has, recorded or sent before this deployment, stays visible: `GET /vaults` lists it and `GET /vaults/:id/funding` still checks it on the chain and records its confirmation. `POST /jobs` for a Config A vault gets 503 `solver_not_served` before any reservation, outpoint or GPU, is written. Existing Config A vaults and jobs stay readable.

`GET /config` returns `solverProtocol` (`pqb-v1`, or null when the deployment serves no release) alongside `solverReleaseId`. A new withdrawal requires the served release to match its vault's protocol and generator, otherwise `solver_not_served` is returned before outpoint reservation. A deployment serves one release at a time ([app / grinder boundary](GRINDER.md#the-served-release)).

PQB jobs retain the app's `pinning`, `round1`, `round2`, `verification` stage names: the two round stages map to worker `round0` and `round1`. A solved PQB result has eight `round1` indices and nine `round2` indices from a shared 109-entry table, without overlap, plus `solution.pqb` containing `pinning`, `round0`, and `round1` public hit lines. They are sealed into the local signing backup with the exact solution. Signed PQB withdrawals disclose selected HORS and menu witness material by design; see [PQB support](PQB.md) and [key custody](KEY-CUSTODY.md).

## Withdrawal phase

A withdrawal's `phase` is the state the coordinator, resume, and reconciliation follow. `status` is that phase's public status: `queued`, `searching`, `paused`, `failed`, `awaiting_authorization`, `submitted`, or `confirmed`. While `phase.status` is `paused`, `phase.cause.kind` is why, `phase.cause.unknownSubmission` means a paid GPU POST has no recorded outcome, and `phase.cause.operatorReview` means resume waits for an operator. `error` is the sentence shown for that pause. Resume returns 409 `reconcile_required` when `unknownSubmission` is set, unless an operator has recorded that the POST was not submitted, and 409 `operator_review_required` when `operatorReview` is set or a hold (`reviewHeld`, `grinderImageChanged`, retired provider work) is set. A job with no `phase` is read the same way from its status, its holds, and `error`.

## Withdrawal GPU fields

A job record (`GET /jobs` and `GET /jobs/:id/status`, the `Job` schema in the OpenAPI document) carries what its GPU search used and could use:

- `gpuUsdPerHour`: Runpod's serverless price in USD for one RTX 4090 for an hour, read once before the withdrawal's first paid GPU submission and used for all of them. `gpuPriceReadAt` is when it was read.
- `gpuCapSeconds`: the most GPU seconds the withdrawal may reserve, the deployment's per-withdrawal USD cap (`maxJobUsd`, USD 100), or `gpuCapRaisedUsd` after an operator raise, divided by `gpuUsdPerHour`, frozen with the price. Each paid submission reserves a worker start-up, its execution timeout and the worker's idle wait after it (545 seconds), and none is refunded. What the cap doesn't cover is in the runbook's [spend cap](OPERATIONAL-RUNBOOK.md#spend-cap).
- `gpuCapRaisedUsd`: the USD amount an operator raised the withdrawal's cap to, at most the deployment's `maxRaisedJobUsd` (USD 300). An operator can raise the cap of a withdrawal paused at it, with no chunk left, and a permanent `CAPRAISE#` audit row keeps the cap it replaced; `gpuCapSeconds` is then that amount divided by the frozen `gpuUsdPerHour`. The withdrawal stays paused until its owner resumes it, and its reservations are unchanged ([raise a withdrawal's GPU cap](OPERATIONAL-RUNBOOK.md#raise-a-withdrawals-gpu-cap)).
- `grinderImage`: the grinder image, by digest, the withdrawal's paid work runs on. It is recorded at the first paid submission and changed only by an operator re-pin, whose `REPIN#` audit row keeps the old image. A paid submission is made only while the deployment serves this image; otherwise the withdrawal pauses with nothing submitted, and resume refuses it (409 `operator_review_required`) until an operator has reviewed it. An operator can move a paused withdrawal on which the old image produced nothing (no chunk left and no GPU result recorded) to the deployment's image: `grinderImage` then names that image. An image-change pause becomes "Compute interrupted"; any other pause keeps its cause, with the image sentence in `error` replaced by the "Compute interrupted" one. Resume then accepts it unless that cause still needs review.
- `grinderSha256`: the grinder binary's sha256 its first finished unit reported. A unit reporting another stops the tick for the operator.
- `reviewHeld`: set when a GPU unit returned candidates the CPU check didn't accept. The withdrawal stays paused, even if a later hit finishes its search, and the app never clears it: resume (409 `operator_review_required`), the solved result (404 `solved_result_unavailable`) and submission (`job_state_invalid`) are refused until an operator has reviewed it.
- `usage`: the time its finished GPU chunks took, from each chunk's Runpod job record: `chunks`, `failed`, `runMs` (Runpod's `executionTime`), `queueMs` (`delayTime`: queueing, worker start and image pull) and `unmeasured`. It is a measurement, not a bill.

Each is absent until it first applies. See the runbook's [spend cap](OPERATIONAL-RUNBOOK.md#spend-cap) and [measured GPU usage](OPERATIONAL-RUNBOOK.md#measured-gpu-usage).
