# API

The JSON HTTP API that the web app, the SDK and your own integration call. This page is for client integrators. If you are new to QSB, start with [QSB for custodians](CUSTODIANS.md); if you write TypeScript, the [SDK](../sdk/README.md) wraps these routes. How the server implements and operates the API is in the [operator notes](operator/API.md).

The API is non-custodial. Private keys, passphrases and unrevealed one-time material stay on your side, and no request field accepts them. A signed withdrawal discloses selected HORS preimages and menu signatures, with one ECDSA signature and its public key or two native signatures. [Key custody](KEY-CUSTODY.md) says who holds what.

## Base URL and reference

Call `https://qsbvault.app/v1`. Paths on this page are relative to it. `/api` serves the same routes as a compatibility alias; use `/v1` for new work. There is one network, Bitcoin mainnet, and no sandbox.

[`openapi.json`](api/openapi.json) is the OpenAPI 3.1 reference: every route, its sign-in requirement, its request and response schemas, an example of each, and the error codes it can return. The examples are recorded from the real server code, with a stand-in chain, miner and search. Their addresses, transactions and tokens are placeholders, so never pay an address shown there. Strings that end in `…` are cut to keep the file readable: a real PQB `publicStateJson` is about 33 KB.

`GET /config` needs no sign-in and tells you what the deployment offers: whether deposits and withdrawals are on (`operationsEnabled`, `exactSubmitEnabled`), whether it accepts API keys (`apiKeysEnabled`), the limits that apply to you (`ownerLimits`) and the solver release it serves.

```sh
curl https://qsbvault.app/v1/config
```

## A deposit and a withdrawal, call by call

1. **Sign in.** `POST /auth/challenge` with your address, sign the returned `message` with BIP-322, and exchange the signature at `POST /auth/verify` for a session token that lasts one hour. `POST /auth/sign-out` with that token ends it sooner.
2. **Register the vault.** Generate it on your side, back it up, then send its public record to `POST /vaults`.
3. **Deposit.** Pick a confirmed output from `GET /payment-utxos`, build and sign a transaction whose output 0 pays the vault script, and send it to `POST /vaults/{id}/fund/submit`. It must spend 1 to 8 signed segwit inputs and have at most three outputs (the vault, the optional service fee and change), or it is refused with 409 `funding_transaction_invalid` before anything is sent. A resend of a recorded deposit is not checked again. A 201 is not acceptance: read `submission`. On `uncertain`, resend the same bytes; on `rejected`, the vault is unfunded again. Otherwise poll `GET /vaults/{id}/funding` until `status.confirmed` is true.
4. **Request the withdrawal.** `POST /jobs` with the destination, the output value and the fee. This starts the GPU search. The fee is fixed for good once the job exists, so the service refuses one below the miner's current minimum, or above 1,000 sat/vB, with 400 `withdrawal_invalid`, and 503 `miner_rate_unavailable` when it can't read the minimum. The rate is the fee over the largest size the transaction can have, as the SDK computes it. A retry of an existing job isn't checked again.
5. **Wait.** Follow [events](#events-and-webhooks) or poll `GET /jobs/{id}/status` until the job is `awaiting_authorization`.
6. **Authorize and submit.** Read `GET /jobs/{id}/solved-result`, assemble and sign locally, and send the transaction to `POST /jobs/{id}/submit`. Then poll `GET /jobs/{id}/status` until it is `confirmed`. If the submission fails or its outcome is `uncertain`, follow [the retry rule](#errors).

## Request headers

Send a session token or an API key as `X-Qsb-Authorization: Bearer <credential>` or `Authorization: Bearer <credential>`. If both carry a bearer, `X-Qsb-Authorization` wins. Request bodies are JSON.

Call the API from your backend. Browser calls from other origins are blocked: CORS allows only the web app's own origin and one Starknet Innovation demo origin. Credentials travel in headers, never in cookies.

Every answer is current state and carries `Cache-Control: no-store`.

## Errors

Every error the API returns has a JSON body with a message and a code:

```json
{ "error": "Vault not found", "code": "vault_not_found" }
```

- `error` is for people. Its wording can change, so don't parse it.
- `code` is stable and machine-readable. Branch on it.
- A 429 without a JSON body comes from the load balancer when the deployment limits requests per client address: about 20 a minute to `/auth/*` and 300 a minute to everything else. The window is a rolling minute and the answer carries no `Retry-After`: wait a minute and retry.
- `invalid_request` usually adds `issues`, each with a `path` and a `message`; a malformed `GET /events` query doesn't. `operations_disabled` from `POST /vaults/{id}/fund` adds the release `checks`.
- A code isn't tied to one HTTP status. For example, `vault_not_found` is a 404 from the vault routes and a 409 from deposit submission.
- Errors produced in front of the API, such as a load balancer timeout or a route that doesn't exist, have no `code` and may not be JSON.

**Never treat a 502 or 503 from a submission as a refusal.** On `POST /vaults/{id}/fund/submit`, `POST /vaults/{id}/fund/resubmit` and `POST /jobs/{id}/submit`, an earlier attempt may have reached the miner. Keep the signed bytes. Resend a deposit only as those same bytes. For a withdrawal, read `GET /jobs/{id}/status` first. If the job has a `txid`, the submission is recorded: never submit again. If it is still `awaiting_authorization` with no `txid`, nothing was sent, and you can submit the same signed bytes again. The SDK treats only these refusals as final: `submit_disabled` for a withdrawal, the owner limit codes, and `vault_script_registered` or `vault_not_served` for a deposit.

When a provider behind the API fails:

- `chain_unavailable` (503): no chain provider answered: each gave no answer or an error, such as too many requests (429). Inputs (a payment input, a withdrawal's inputs at creation and at submission) are checked with every provider, so it is also returned when one of them doesn't answer or they disagree about whether an input is spent. Retry later, and poll no faster than once a minute.
- `chain_error`: its answer didn't parse (502), or was too large or failed a check (409).
- `miner_unavailable` (503): the service's miner credential can't be read or was refused. Contact the service operator.
- `miner_request_failed` (502): the miner gave no usable answer.

`input_not_found` is a 409: the output index doesn't exist in that transaction, so retrying the same outpoint can't succeed.

| Area | Codes |
|---|---|
| Request | `invalid_request`, `request_too_large`, `network_mismatch` |
| Sign-in | `auth_required`, `session_expired`, `challenge_expired`, `signature_invalid`, `app_origin_unavailable` |
| API keys | `api_key_invalid`, `api_key_revoked`, `api_key_not_allowed`, `api_key_scope_denied`, `api_key_limit_reached`, `api_key_not_found`, `api_keys_disabled` |
| Signed withdrawals | `withdrawal_signature_required`, `withdrawal_signature_invalid`, `setting_changed`, `setting_signature_invalid` |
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

The `ApiErrorCode` schema in [`openapi.json`](api/openapi.json) gives each code's meaning. In the SDK, a failed request throws `ApiRequestError`, which carries the `status`, and the `code` when the body has one.

## Per-owner limits

A deployment can limit what one owner, the signed-in wallet address, may do. `GET /config` reports the limits as `ownerLimits`: whether there is an allowlist and whether you are on it, `maxActiveJobs` and `maxGpuSeconds`. Null for either of those two means no limit. `allowlisted` is null when there is no allowlist or when you sent no credential, so send yours to see your own standing. A refusal writes nothing and starts nothing.

- **Allowlist.** Other owners get 403 `owner_not_allowlisted` when they register a vault, deposit, export a signed deposit (`GET /vaults/{id}/fund/signed`), create or resume a withdrawal, or register a webhook. Running withdrawals of an owner who isn't listed pause.
- **Active withdrawals.** `maxActiveJobs` is the most withdrawals you can have queued or searching. Over it, creating or resuming one returns 429 `owner_active_withdrawal_limit`. Pausing a withdrawal frees a slot.
- **GPU budget.** `maxGpuSeconds` covers all your withdrawals together. Once it can't cover another submission, `POST /jobs` returns 429 `owner_gpu_budget_reached`, and running withdrawals pause.

If two requests race for the last slot, the loser gets 409 `state_conflict`. 503 `owner_limits_invalid` means the deployment's limits are misconfigured, and `ownerLimits` is then null: contact the service operator.

Sign-in, all other reads, pausing, [cancelling](#cancel-a-withdrawal-that-was-never-created) and `POST /jobs/{id}/submit` always stay open, so a limit can't stop you from submitting a withdrawal that is already solved.

## Vault registration

`POST /vaults` registers the public record of a vault you generated. A script belongs to one vault and takes one deposit, so the server refuses a script that isn't new, and then writes nothing:

- **409 `vault_script_paid`**: something has already paid this script, confirmed or in the mempool, spent or not.
- **409 `vault_script_registered`**: another vault here already has this script. The message never names that vault or its address.
- **409 `vault_secrets_reused`**: another of your PQB vaults uses the same HORS commitments, which means the same seed. The server checks only the signed-in owner's vaults, so your custody system must prevent reuse across wallets and deployments.
- **503 `chain_unavailable`, or `chain_error`**: the server couldn't check the chain. Retry later.

Repeating a registration that succeeded returns 409 `state_conflict`. To make retries safe, send an [`Idempotency-Key`](#idempotency-key): within 24 hours a repeat then gets the original 201 replayed.

A vault listed in `noDeposit` by `GET /vaults` takes no deposit, because another vault holds its script. The deposit routes refuse it with `vault_script_registered`, and resending gets the same answer. A deposit it already has stays withdrawable.

## Vault protocols

The service registers and takes deposits into PQB vaults only. `POST /vaults` takes `config: "PQB"` with a matching `configuration`. The public state holds the script, the dummy-signature table in the order the script pushes it, the curve-point menus and, after construction v0, the `version`. For construction v1, an optional [external signing policy](PQB.md#external-ecdsa-signing) holds the three sorted native public keys or the MPC group key, and must match the script. Seeds, menu scalars, partial signatures and MPC shares are never request fields.

`GET /config` returns `solverReleaseId` and `solverProtocol`. A withdrawal uses the release served when it is created. If that release can't search the vault, `POST /jobs` returns `solver_not_served` before reserving anything.

A solved result has eight `round1` and nine `round2` indices from one 109-entry table, without overlap, and `solution.pqb` with the public hit lines for `pinning`, `round0` and `round1`. The job stages `round1` and `round2` correspond to the hit lines `round0` and `round1`.

The older Config A protocol is read-only: its existing vaults and jobs stay listed, and its deposits (`vault_not_served`) and withdrawals (`solver_not_served`) are refused.

## Listing vaults

A vault record is about 43 KB, mostly its public state, so an owner with many vaults should page or read one:
- `GET /api/vaults?limit=<1-100>&after=<cursor>` returns one page in vault-id order, with `next`: pass it as `after` until it is `null`. The default page is 50 when only `after` is given. A vault registered while you page can be missed if its id sorts before the cursor.
- `GET /api/vaults?id=<vault id>` returns that vault alone in `vaults`, or an empty list. It can't be combined with `limit` or `after`.
- Without parameters it returns every vault and no `next`.

`resendable`, `noDeposit` and `strayPayments` cover the vaults in the response. The SDK's `vaults.list()` reads page by page, and its other calls read only their own vault, except `vaults.create`, which compares the new vault with every existing one.

## Stray payments

A vault takes exactly one deposit, its recorded `funding`. **Never pay a vault's script a second time.** No withdrawal spends such a payment, and the service offers no way to recover it.

`GET /vaults/{id}/funding` checks for confirmed payments beyond the deposit and flags any it finds. The flag appears as `strayPayments` in that response and in `GET /vaults`: `{ vaultId, count, sats, outputs }`. `count` and `sats` cover every such output, and `outputs` lists the first 20. A `deposit.stray_payment` event goes to your event log and webhooks.

The check runs only when that route is called. If you don't use the web app, call it for each funded vault about once an hour.

## Miner rates

`GET /rates` returns MARA Slipstream's current quote in sat/vB. For a deposit or withdrawal, use a fee rate at or above the higher of `slipstream_rate` and `submit_fee_rate`; the SDK and the web app refuse anything lower. `market_rate` is the mempool priority rate, not a minimum here. Without a quote the route returns 503 `miner_rate_unavailable`.

## Service fee

A deployment may offer an optional, fixed USD 200 service fee, paid in BTC. Paying it is your choice. No route requires it or checks it.

`GET /config` reports `serviceFeeAddress`, or null when no fee is offered. `GET /service-fee` returns the quote: `usd`, `btcUsd` (the Coinbase spot price), `sats`, `address` and `quotedAt`. It returns 404 `service_fee_not_offered` or 503 `service_fee_price_unavailable` when there is none.

To pay it, add it to the vault's one deposit as output 1, after the vault output and before any change. Before you do, check that `address` equals the configured `serviceFeeAddress` and that `sats` is USD 200 at the quoted `btcUsd`, rounded up to a whole satoshi. The SDK makes both checks and refuses a quote above your `maxSats`.

## Cancel a withdrawal that was never created

If you don't know whether a `POST /jobs` succeeded, you can send the same manifest again: it returns the existing job or creates it. To give that withdrawal up instead, for example to change its destination or fee, call `POST /jobs/{id}/cancel` with the manifest's `idempotencyKey` as the id. Ids are matched exactly, letter case included.

- **200 `{ "id": …, "cancelled": true }`**: the service has no such withdrawal and will never create one with this id. If the original request arrives later, it gets 409 `withdrawal_cancelled`. You can now create another withdrawal with a new `idempotencyKey`.
- **409 `withdrawal_exists`**: the withdrawal was created, and nothing changed. It can't be cancelled or replaced, whatever its status, and its deposit stays reserved to it. Carry on with it.
- **No answer, 409 `state_conflict` or 500 `internal_error`**: the outcome isn't settled. Send the same cancellation again until you get one of the answers above. Repeating it is safe.

Don't create a replacement before you have the 200. The route works even when withdrawals are switched off or an owner limit applies to you.

## Withdrawal status

A job's `status` is `queued`, `searching`, `paused`, `failed`, `awaiting_authorization`, `submitted` or `confirmed`. While it is `paused`, `phase.cause` has the reason and `error` has a sentence for people, unless you paused it yourself. An older job may have no `phase`: then contact the service operator before you resume it. Otherwise check the two flags first, then the kind:

- `phase.cause.unknownSubmission` is true: a paid GPU request has no recorded outcome. Contact the service operator. Until they settle it, resume returns 409 `reconcile_required`.
- `phase.cause.operatorReview` is true, or the job has `reviewHeld`: contact the service operator. Until they have reviewed it, resume returns 409 `operator_review_required`.
- `phase.cause.kind` is `owner`, `chain_unavailable`, `compute_interrupted` or `incomplete_unit`: call `POST /jobs/{id}/resume`. For `chain_unavailable`, wait until the chain provider answers again.
- `phase.cause.kind` is `provider_unconfirmed`: the service couldn't confirm its GPU provider's settings or price, and submitted nothing. Wait, then resume. If it pauses for the same reason again, contact the service operator.
- Any other kind: contact the service operator before you resume. The cause is on the service's side, such as a GPU cap or budget that is used up (`gpu_limit`, `owner_gpu_budget`), a switch or allowlist (`deployment_blocked`), or a solver release that is no longer served (`solver_not_served`). Until the cause is fixed, a resume is refused or the withdrawal pauses again.

`POST /jobs/{id}/submit` returns `submitted`, `confirmed`, `conflict` or `uncertain`. On `uncertain`, don't submit again and don't sign a replacement. Keep the helper input unspent, and read `GET /transactions/{txid}/status`. `conflict` means a different transaction spent the deposit, so this one can never confirm: contact the service operator, and don't submit again or spend the helper input.

## Withdrawal GPU fields

A job shows what its search used and could use. Each field is absent until it first applies.

- `gpuUsdPerHour` and `gpuPriceReadAt`: the GPU price, read once before the first paid submission and used for all of them.
- `gpuCapSeconds`: the most GPU seconds this withdrawal may reserve, which is the service's USD 100 cap divided by that price. A withdrawal that reaches the cap pauses.
- `gpuCapRaisedUsd`: the higher cap, at most USD 300, when an operator raised it. The withdrawal stays paused until you resume it.
- `usage`: the time finished GPU chunks took, as `chunks`, `failed`, `runMs`, `queueMs` and `unmeasured`. It is a measurement, not a bill.
- `grinderImage` and `grinderSha256`: the search software this withdrawal runs on.

## Events and webhooks

Withdrawals take hours. Instead of polling each job, read your account's event log, and optionally register webhooks that tell you when to read it. The log is the record; a webhook is only a notification. Reading events and listing webhooks takes a session or an API key with the `read` scope. Registering and deleting a webhook takes a session.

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
| `api_key.created` | An API key was issued for your address. If you didn't make it, someone holds a session for your address: revoke the key, check your webhooks, and don't sign anything you didn't start. Sessions expire after an hour. |
| `api_key.revoked` | An API key was revoked. |

An event holds identifiers and statuses, never transaction bytes, scripts or anything secret:

```json
{ "id": "evt_…", "type": "withdrawal.awaiting_authorization", "subjectId": "<job id>", "status": "awaiting_authorization", "stage": "verification", "at": "2026-01-15T12:00:00.000Z" }
```

`subjectId` is the job id for `withdrawal.*`, the vault id for `deposit.*` and the API key id for `api_key.*`, whose `status` is `active` or `revoked`. `stage` is on withdrawal events only.

### Read the log

`GET /events?after=<cursor>&limit=<1-100>` returns `{ events, next, hasMore }`, oldest first. Keep `next` and pass it as `after` on the next call. Without `after` you get everything retained. Events are kept for 30 days and listed once they are 10 seconds old.

In rare cases a slow request can change a status without writing its event. The job and vault routes always show the current state, so check them before acting on a missing event.

### Register a webhook

- `POST /webhooks` with `{ "url": "https://…", "events": ["withdrawal.awaiting_authorization"] }` returns `{ webhook, secret }`. Omit `events` for all types, including any added later: check `type` before treating `subjectId` as a job or vault. **The secret is shown only in this response.** You can have 5 webhooks.
- `GET /webhooks` lists them with `status` (`active` or `failing`), `failures`, `pending`, and the last delivery and failure.
- `POST /webhooks/{id}/delete` removes one and its queued deliveries. To rotate a secret, delete the webhook and register it again.

The service keeps the secret, because it signs deliveries with it. It can stay in database backups for up to 35 days after you delete the webhook.

The URL must be `https` on port 443, without credentials, on a public host. Private and reserved addresses are refused at registration and again at every delivery. Redirects aren't followed.

### Verify a delivery

Each delivery is a `POST` of one event as JSON, with two headers:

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

Answer with any 2xx within 1 second. Slower answers can time out. The response body is ignored.

### Delivery and retries

Delivery is at least once and best effort. Deliveries can arrive late, out of order or more than once, so reconcile with `at`, `QSB-Event-Id` and the event log.

- After a failed attempt the webhook waits 30 s, 2 min, 10 min, 30 min, 1 h, 2 h, then 4 h between tries.
- An event is dropped after 8 failed attempts. A webhook that fails 8 times in a row is marked `failing` and gets no more deliveries: delete it and register it again.
- Up to 100 deliveries wait per account. Past that the oldest are dropped.
- Retries can wait for your account's next API call or search step, depending on how the service is deployed. Read the event log on a schedule even if you use webhooks.

## Idempotency-Key

These POSTs accept an optional `Idempotency-Key` header, 8 to 128 characters from `A-Z a-z 0-9 _ -`:

- `/vaults`
- `/vaults/{id}/fund`
- `/vaults/{id}/fund/submit`
- `/vaults/{id}/fund/resubmit`
- `/jobs/{id}/submit`
- `/jobs/{id}/pause`
- `/jobs/{id}/resume`

A key names one attempt. It belongs to one owner and one route, and for 24 hours it is bound to its first request's path and body. A retry with the same key gets:

- **the same request, after a 2xx that settled the outcome**, including a deposit MARA refused (`submission: "rejected"`): the stored status and body, with `Idempotency-Replayed: true`. Nothing runs again.
- **the same request, while the first is still running**: 409 `idempotency_in_progress`, with `Retry-After`.
- **the same request, after an error, an `"uncertain"` outcome or a first request that never finished**: the request runs again, as it would without the header.
- **a different path or body**: 409 `idempotency_conflict`.

A replay is the first attempt's result and may be stale. Read current state from the GET routes. A new attempt, such as a second pause or a resend after MARA dropped a deposit, needs a new key.

The header never causes a second submission: a deposit resend sends only the stored bytes, and a withdrawal that was already sent is never sent again.

`POST /jobs` uses the `idempotencyKey` in its body instead, which also becomes the job id. The same manifest again returns the existing job and takes no extra slot. A different manifest is `idempotency_conflict`. A replay that arrives while the first request is still starting the search gets 409 `state_conflict`: retry a little later. The server stores transaction ids in lowercase, so hash the lowercase manifest when you compare `manifestHash`.

Other routes ignore the header. If the response to `POST /webhooks` or `POST /api-keys` is lost, the secret in it can't be recovered: list the entries, delete or revoke the extra one and create another.

## API keys

An API key lets a backend act for a wallet address without signing in every hour. **Keys are off unless the deployment turns them on.** Read `apiKeysEnabled` from `GET /config` first. While it is false, creating or using a key returns 503 `api_keys_disabled`, and you need a wallet session.

- `POST /api-keys` with `{ "name", "scopes", "expiresInDays"? }` returns `{ key, apiKey }`. The key is shown once; the service stores only its SHA-256. Keys last 30 days by default and 90 at most. You can have 10 active keys.
- `GET /api-keys` lists each key's name, scopes, expiry and status (`active`, `expired` or `revoked`), never the key.
- `POST /api-keys/{id}/revoke` revokes a key at once. Listing and revoking work even while keys are off.

These three routes, like `POST /auth/sign-out`, take a wallet session only: a key can't create, list or revoke keys. A key acts for its owner, so the [per-owner limits](#per-owner-limits) apply to it. It looks like `qsb_mainnet_<43 base64url characters>`, and you send it like a session token ([request headers](#request-headers)).

### Scopes

- `read`: every signed-in `GET` except `/api-keys` and `/vaults/{id}/fund/signed`, plus `POST /payment-input`, a lookup that writes nothing.
- `vaults`: register a vault, deposit into it, and export its signed deposit (`GET /vaults/{id}/fund/signed`).
- `withdrawals`: create, cancel, pause and resume a withdrawal, and change the [signed-withdrawal setting](#signed-withdrawals) with a wallet signature.
- `submit`: submit a signed withdrawal.

Each operation in [`openapi.json`](api/openapi.json) that takes a key names the scope it needs. An unknown, expired or revoked key gets a 401. A missing scope, or a route that takes a session only, gets a 403.

## Signed withdrawals

A new withdrawal reserves the vault's deposit for good: nothing can cancel a withdrawal once it is created. So anyone holding a session or a `withdrawals` key for your address could reserve a deposit for a withdrawal your custody will never sign, and the vault could then only be spent through the [exit route](EXIT-ROUTE.md). To stop that, require your wallet's signature on every new withdrawal. **It is off unless you turn it on.**

- `GET /account/signed-withdrawals` returns `{ required, nextChange }`.
- `POST /account/signed-withdrawals` with `{ "required": true, "change": <nextChange>, "signature" }` turns it on; `"required": false` turns it off. `signature` is your wallet's BIP-322 signature of this message, lines joined with `\n`:

  ```
  QSB Vault setting
  Origin: <the app origin, as in the sign-in challenge>
  Address: <your address>
  Network: bitcoin-mainnet
  Signed withdrawals: required
  Change: <nextChange>
  This signature changes an account setting only. It does not authorize a Bitcoin transaction.
  ```

  To turn it off, sign `Signed withdrawals: not required` instead. `Origin` is the deployment's app origin, `https://qsbvault.app` for the hosted service, so a signature made for another deployment doesn't work here. A session or key alone can't change the setting either way, and each signature works once. A stale `change` gets 409 `setting_changed`; a bad signature 403 `setting_signature_invalid`.

While it is on, `POST /jobs` for a new withdrawal needs your wallet's BIP-322 signature of the message below in the `X-Qsb-Withdrawal-Signature` header. Without one the answer is 403 `withdrawal_signature_required`, with a wrong one 403 `withdrawal_signature_invalid`, and nothing is created or reserved. Sending the same manifest for a withdrawal that already exists returns it without a signature. A withdrawal being created while you turn the setting on fails rather than slip through.

```
QSB Vault withdrawal
Origin: <the app origin, as in the sign-in challenge>
Address: <your address>
Network: bitcoin-mainnet
Withdrawal: <idempotencyKey>
Vault: <vaultId>
Deposit: <funding txid, lowercase>:<vout>
Helper: <helper txid, lowercase>:<vout>
Destination: <destination>
Payout: <outputValue> sats
Fee: <fee> sats
This signature lets the service start this withdrawal. It does not authorize a Bitcoin transaction.
```

A withdrawal without a helper has `Helper: none`. A client that doesn't support this, such as SDK 0.1.0-rc.2, can still resume existing withdrawals but gets 403 on new ones once the setting is on. An unattended backend can then create withdrawals only if it can have the owner address sign messages. The web app signs with your wallet when the setting is on.
