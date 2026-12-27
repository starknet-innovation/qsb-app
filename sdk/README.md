# QSB TypeScript SDK and `qsb` CLI

Research prerelease for Node.js 22+. Original SDK distribution code and SDK examples are MIT licensed. Bundled upstream licenses and notices are under `public/qsb` and `public/pqb`. The deployment's mainnet switches govern operations. QSB deploys on mainnet only.

The SDK plans and validates public transactions and calls the service API. **All vault key material, wallet keys, recovery backups, passphrases, credential storage and durable one-time authorization live in caller-owned components outside qsb-app.** PQB seeds never enter the SDK or CLI. A signed withdrawal intentionally contains its selected HORS preimages, menu signatures and either one ECDSA co-signature and public key or two native co-signatures.

## Install

The SDK is not on npm. Install the [GitHub prerelease](https://github.com/starknet-innovation/qsb-app/releases/tag/sdk-v0.1.0-rc.4), which also holds the tarball's `SHA256SUMS`.

```sh
npm install https://github.com/starknet-innovation/qsb-app/releases/download/sdk-v0.1.0-rc.4/starknet-innovation-qsb-sdk-0.1.0-rc.4.tgz
```

Releases after 0.1.0-rc.4 are built from their tag by [a workflow](https://github.com/starknet-innovation/qsb-app/blob/main/.github/workflows/sdk-release.yml), which checks that two builds give the same tarball and records build provenance for it. Check a downloaded tarball against `SHA256SUMS`, and its provenance with `gh attestation verify <tarball> --repo starknet-innovation/qsb-app`, before installing it from the file.

[Run the reference wallet](https://github.com/starknet-innovation/qsb-app/tree/sdk-v0.1.0-rc.4/examples/sdk) from the source checkout. The demo uses disposable local providers. No private-key signer or demo wallet ships inside the SDK package.

[Changes per version](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/sdk/CHANGELOG.md) · [Report a vulnerability](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/SECURITY.md)

## External providers

```ts
import { QsbClient, type ExternalCustody, type AuthorizationStore, type Credentials,
  type Signer, type VaultDescriptor, type WithdrawalReview } from "@starknet-innovation/qsb-sdk";

// These adapters talk to your own manager/wallet, preferably in separate processes.
declare const custody: ExternalCustody;
declare const authorizations: AuthorizationStore;
declare const credentials: Credentials;
declare const signer: Signer;
declare const descriptor: VaultDescriptor; // generated and backed up outside qsb-app
// Your choices for one deposit and one withdrawal.
declare const utxos: { txid: string; vout: number }[]; // the signer's coins that fund the deposit
declare const helper: { txid: string; vout: number } | undefined; // the signer's coin added as input 0
declare const destination: string;
declare const yourApprovalGate: (review: WithdrawalReview) => Promise<boolean>;

const qsb = new QsbClient({ baseUrl: "https://app.example", custody, authorizations, credentials, signer });
const { vault } = await qsb.vaults.create({ name: "cold-1", descriptor });
const prepared = await qsb.deposits.prepare(vault.id, {
  amount: 200_000n, feeRate: "2", utxos,
});
const signed = await signer.signPsbt(signer.address, prepared.psbt, prepared.signInputs);
await qsb.deposits.submit(prepared, signed, { costAccepted: true });

const { job } = await qsb.withdrawals.create({ vaultId: vault.id, helper, destination,
  feeRate: "3", costAccepted: true });
// A PQB vault may omit `helper`: the vault is then the only input and pays the fee.
// After a restart or an unanswered create, use the same durable external store:
await qsb.withdrawals.create({ vaultId: vault.id, costAccepted: true });

// After the search completes:
const request = await qsb.withdrawals.prepare(job.id); // public, exportable for review
const result = await qsb.withdrawals.assemble(job.id); // external vault authorization + helper signature, if any
await qsb.withdrawals.submit(result, { approve: async review =>
  await yourApprovalGate(review) ? review.txid : false });
```

Set `QSB_NETWORK=mainnet` before importing the SDK. `basePath` defaults to `/v1`; `/api` is the compatibility alias. `fetch`, `timeoutMs` and `pendingDeposits` are optional. Use durable pending-deposit storage across process restarts. `publicApi({ baseUrl })` reads configuration, rates and the optional service fee without any providers.

`rates()` returns MARA Slipstream's quote. The SDK refuses a deposit or withdrawal whose `feeRate` is below the higher of `slipstream_rate` and `submit_fee_rate`, and refuses to submit at all when the quote lacks a positive `slipstream_rate` or a valid `submit_fee_rate`. `market_rate` is the unmultiplied mempool rate and isn't a minimum for Slipstream.

`Signer` supplies the compressed public key, its P2WPKH or P2SH-P2WPKH address, and `signPsbt(address, psbt, inputs)`. It signs without broadcasting. That wallet owns the service session, funds the deposit and supplies the helper input, when the withdrawal has one. Authentication happens externally: `credentials.get()` supplies a fresh session token or scoped mainnet API key for each request. The SDK uses it transiently in `X-Qsb-Authorization`, follows no redirects and stores no credential cache. The external login implementation must validate the BIP-322 challenge's address, network, expected app origin and session-only purpose before signing it.

## PQB external custody

A `VaultDescriptor` contains exactly `config`, `scriptHex`, `scriptHash` and `publicStateJson`. For PQB, its public state contains the dummy-signature table and curve-point menus, and `"version": "v1"` for a construction-v1 vault such as the PQB Ledger app's (none for v0); no seed, scalar or private co-signature key is accepted. The SDK checks the schema, script hash, configuration and public-state/script binding, including the ordered dummy-signature table extracted from the locking script and each stage's menu constant where the construction fixes it. Reordered or mutated table entries are refused before registration or paid search. `custody.confirmVault(vault)` must independently establish that the exact descriptor can be recovered from durably stored material. It runs before registration and deposit preparation. For any PQB vault without a stored descriptor pin it also runs before deposit submission, withdrawal creation or signing preparation. Compare the complete public descriptor to independently recovered data, including the presence or absence of a signing policy. An MPC vault and a standard vault can have identical script layouts. A public descriptor alone cannot prove recoverability. The external manager must also prevent one-time material reuse across wallets and deployments; the SDK's additional overlap check covers only the current owner's registered vaults, as the service lists them, so it can't catch reuse a service hides.

### Generating vaults

The package contains no vault generator or witness assembler, because both handle secrets. Your custody manager needs its own. This repository's are in the [tagged source](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/src/lib/pqb.ts) (`generatePqb`, `adoptPqb`, `assemblePqb`), and the reference wallet's [custody provider](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/examples/sdk/custody.ts) shows them behind `ExternalCustody`. Check out the tag and run them only inside the trusted manager ([procedure](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/docs/PQB.md#external-ecdsa-signing)). The generator core in `src/pqb-core` carries its upstream's MIT license. `src/lib/pqb.ts` is original application code, for which no license has been selected outside the SDK distribution.

### External ECDSA options

For a new PQB v1 vault, the external manager can include a public `policy` in `publicStateJson`. The SDK exports the `PqbPolicy` type. Omit the field for standard seed-derived signing.

These policies split the ECDSA key only. **The PQB seed stays a single-party secret, so neither one is threshold custody of the whole vault** ([details](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/docs/PQB.md#external-ecdsa-signing)).

| Policy | What the manager verifies and supplies |
| --- | --- |
| `{ kind: "native", keys: [a, b, c] }` | Three distinct compressed public keys in ascending lowercase hex order. Confirm each participant controls its key and that the keys are independently held. Collect two low-S DER signatures with trailing `01` in script key order. |
| `{ kind: "mpc", groupKey }` | One compressed group public key in lowercase hex. The external provider manages the threshold, participant authentication, key shares and recovery. Obtain one low-S DER signature with trailing `01`. Bitcoin and the SDK cannot attest to the provider's quorum. |

The manager must verify recovery of the PQB material **and** the external quorum. For every PQB vault, including standard ones, the SDK pins `configuration.publicStateHash` under `qsb-policy:mainnet:<scriptHash>` in the shared authorization store after custody confirms the descriptor. Preserve that record through recovery. The script commits to the ECDSA keys. Changing them requires a new vault. The reference wallet's [co-signers](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/examples/sdk/cosigners.ts) show both policies.

For either policy, `WithdrawalSigningRequest.pqbCosign` contains the policy and `sighashAll`, the lowercase hex legacy Bitcoin digest for the vault input. Independently rebuild it before signing, including the complete vault script. Obtain approvals and collect signatures in the external manager. Assemble there and return only the completed vault authorization through the usual callback. Persist completed bytes for retries even if the signer uses randomized nonces. No share or partial signing transcript goes to the SDK or service. The PQB material still has its own custody and one-time disclosure requirements.

### Authorizing a withdrawal

Before authorization, the SDK verifies every PQB hit with the canonical public reference, including the pinning nonce, both selections and FindAndDelete-based problems. It checks the previous transactions and their output values/scripts, and the helper's ownership, if there is one. `WithdrawalSigningRequest` includes the public vault, solved result, unsigned transaction, the previous transactions, the helper identity (absent without a helper) and ordered selections. For PQB it also has `pqbStart`: `sequence`, `locktime`, the 8 round-0 and 9 round-1 table indices in ascending order and the three menu picks, which a device builds the transaction from. The external manager must independently verify these inputs and approve the exact destination, amount and fee, rather than trust supplied labels or hashes.

`custody.authorizeWithdrawal(request)` must durably bind one intent and one assembly **before revealing any one-time material**, and return the same vault-authorized transaction bytes on an identical retry. With a helper, input 0 must remain unsigned and input 1 contains the complete legacy PQB scriptSig; the SDK checks its exact spend, executes its supported script/stack operations and verifies every ECDSA signature before asking the wallet for the helper's SIGHASH_ALL signature. Without a helper (PQB only), the vault is input 0 and the returned transaction is complete: the SDK runs the same checks and returns it as the signed result, with no `helperSighash` field and no wallet call. These local checks are not Bitcoin Core consensus evidence. The service still runs Core's interpreter on the exact signed transaction before its one permitted MARA submission.

For Config A, the SDK rebuilds public state from commitments, verifies the solution through the pinned manifest-checked Python runtime and reconstructs the returned authorization from only the preimages it discloses. It never receives the complete secret set. Failed Config A runtime initialization is discarded, so the same public operation can retry after a transient startup or source-read failure; successfully initialized runtimes remain cached. Both protocols use the same external authorization journal and transaction approval path. A withdrawal pins the release the deployment serves when created; a deposit is never bound to a solver release.

## Durable one-time journal

`AuthorizationStore.get(key)` reads a public record. `claim(key, value)` must atomically insert it only if absent, succeed unchanged for an identical value, and reject a different value. A resolved claim must survive crashes. **Every device/process using the vault must share this store; never expire, overwrite or restore it to an earlier snapshot.** There is no in-memory default.

Treat keys as opaque in both `get` and `claim`, and return nothing for a key the store doesn't hold: a store that accepts only some key shapes can block deposits and withdrawals, or stop `withdrawals.cancel` halfway. They bind the mainnet script hash to an exact canonical withdrawal intent (`qsb-intent:mainnet:<hash>`), public transaction/solution (`qsb-assembly:mainnet:<hash>`), the public solved result that assembly is made from (the current intent's key plus `:solved`, kept just before the assembly is bound), and returned assembly bytes (`…:raw`); they also record the vault's deposit outpoint (`qsb-deposit:mainnet:<hash>`) and its confirmed descriptor (`qsb-policy:mainnet:<hash>`). The intent is durable before starting paid search work; the public assembly is bound before the manager releases material; the raw assembly is bound before helper signing, or before a one-input transaction is returned. An unanswered operation retains its claims. Once a solved result is kept, `withdrawals.assemble` and `exit assemble` use it whatever solution the service or an exit file offers, so a custody call that failed can be retried with the same solution, through the exit route if the service is gone. The one exception is an assembly an earlier SDK bound to another solution: that one is then used. The manager must enforce equivalent bindings at its own signing boundary even if another client bypasses the SDK. Claims alone are not permission to disclose secrets.

A cancelled intent keeps its record. The cancellation is a new record (`…:cancelled`), and the replacement intent takes the next key (`qsb-intent:mainnet:<hash>:1`, then `:2`). The assembly key has no such sequence: a vault authorizes one transaction, however many intents were cancelled before it.

A conflicting claim stops the operation. Resume the original intent/assembly; never delete or reset claims to authorize a replacement. Only `withdrawals.cancel`, or `QsbExit.release` without the hosted service, lets you replace an intent ([below](#when-a-withdrawal-cant-proceed)). Provider errors before search creation keep the saved intent available for an identical retry. Unknown withdrawal submission outcomes require operator reconciliation and must never be resubmitted. Retries of a waiting deposit resend only its original signed bytes. Each vault takes one deposit, and `deposits.submit` records its outpoint (`qsb-deposit:mainnet:<hash>`) before it is sent. `withdrawals.create` spends only that output, whatever the service names (`funding_mismatch`), and `deposits.prepare` refuses a vault that has one (`deposit_recorded`), even when the service reports the first deposit as rejected: if it was never sent, or the miner rejected it, sign and submit that same prepared deposit again, or create a new vault if you no longer have it. For a vault funded before this record existed, pass the deposit you made as `funding: { txid, vout }`, or resume a saved intent, which supplies it; the SDK records it only once it matches what the service reports, and without either `create` refuses with `funding_unrecorded`. Stray payments are never spent or recovered through this app. A Config A vault takes none: `deposits.prepare` and `deposits.submit` refuse it before anything is signed or sent, and a server refusal (`vault_not_served`) of a deposit or resend is final.

## Signed withdrawals

Nothing can cancel a withdrawal once the service has created it, and it reserves the vault's deposit. So anyone holding a session or a `withdrawals` API key for your address could create one your custody will never sign, and the vault could then be spent only [without the hosted service](#without-the-hosted-service). To rule that out, require your wallet's signature on each new withdrawal:

```ts
await qsb.account.requireSignedWithdrawals(true); // the signer signs this change
```

The signer then needs `signMessage(address, message)` (BIP-322, base64); the CLI agent's is `wallet.signMessage`. `withdrawals.create` has it sign each new withdrawal's destination, payout and fee before the service creates it, and resuming an existing one needs no signature. A signer without `signMessage` gets `withdrawal_signature_required`, with the intent kept in the journal. Neither a session nor an API key alone can change the setting, so an unattended backend that keeps it on must be able to have the owner address sign messages. It is off unless you turn it on. SDK versions without this support keep working until you do; after that they can resume existing withdrawals, but the service refuses their new ones. The messages name the deployment's origin, taken from `baseUrl`, so `baseUrl` must be the app origin that its sign-in challenge names. [API.md](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/docs/API.md#signed-withdrawals) gives the messages.

## When a withdrawal can't proceed

The SDK throws a `QsbError` for each state below. Branch on its `code`, not its message: `qsbErrorCodes` lists every code and its meaning. `details` carries the rates or the job id, and `cause` the service's `ApiRequestError`, when there is one. Other failures, such as a refused signature check, are plain errors that stop the operation.

**`withdrawals.create` got no answer** (`withdrawal_unconfirmed`). The service may or may not have the withdrawal. Call `create` again with the vault id only. If the service has it, that returns it, whatever the fee minimum or solver release is now. If it doesn't, the saved intent is sent again, unless its terms no longer hold:

- `fee_below_minimum`: the miner's minimum rose above the intent's fee. Wait, or replace the intent.
- `withdrawal_solver_changed`: the service moved to another solver release. Replace the intent.
- `withdrawal_unconfirmed` again, whose `cause` is an `ApiRequestError` with code `input_spent`: an input was spent elsewhere. If it was the helper output, replace the intent with another helper. The same goes for a `state_conflict` that persists: another withdrawal may have reserved the helper.

**Replacing an intent.** Cancel it, then create another:

```ts
try {
  await qsb.withdrawals.create({ vaultId, costAccepted: true });
} catch (error) {
  if (!(error instanceof QsbError) || !["fee_below_minimum", "withdrawal_solver_changed"].includes(error.code)) throw error;
  await qsb.withdrawals.cancel(vaultId);
  await qsb.withdrawals.create({ vaultId, helper, destination, feeRate: "6", costAccepted: true });
}
```

If this stops after the cancellation, the vault has no saved intent, so create again with the full terms. If `create` throws `withdrawal_cancelled`, the service cancelled the intent but your journal hasn't recorded it: call `cancel` again first.

You don't need to know whether the first request arrived. The service either has the withdrawal and refuses to cancel (`withdrawal_exists`), or permanently refuses that intent, even if the request arrives later. The journal releases the intent only after the service's confirmation, so repeat a cancellation that got no answer (`withdrawal_cancel_unconfirmed`). Cancel on the deployment you created on: the SDK refuses an intent saved for another vault record (`withdrawal_intent_elsewhere`), but can't tell when a deployment has lost its own records. Cancelling is refused once the vault's one assembly has started, that is once the journal keeps its solved result or binds it to a transaction (`withdrawal_authorized`). A service without the cancel route answers `withdrawal_cancel_unconfirmed`, and the intent stays in force.

**A withdrawal the service has can't be cancelled or replaced.** Its deposit stays reserved to it, and its destination, amount and fee are fixed before the search because the solution commits to them.

**The miner's minimum rises after the search** (`fee_below_minimum` from `withdrawals.submit`). Nothing is sent and the approval isn't used. The signed withdrawal doesn't expire: keep it, and submit the same bytes when the minimum falls to its rate. The SDK checks the minimum before asking for approval and again after it, because the service makes one submission attempt. `withdrawals.feeStatus(jobId)` returns `feeRate`, `minimumFeeRate` and `sufficient`, so you can check before you gather signers. `feeRate` there assumes the largest possible transaction; the signed one may pay slightly more. There is no way to raise the fee, so choose a `feeRate` with room above the minimum: a search can take hours.

**`withdrawals.submit` got no answer** (`submission_uncertain`). Never submit again. Check `withdrawals.status`.

## Without the hosted service

`QsbExit` and the `qsb exit` commands finish a PQB withdrawal with no API, sign-in or network call: you run the GPU search and send the signed transaction to a miner. It takes the same `custody`, `authorizations` and `signer`, resumes the journal's intent, and claims the same assembly key, so a vault still authorizes one transaction whichever route finishes it. Steps, costs and what is tested: [Withdraw without the hosted service](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/docs/EXIT-ROUTE.md).

## CLI and agent protocol

The CLI uses a caller-owned executable via `--agent /absolute/path/to/adapter` or `QSB_AGENT`. It spawns it without a shell or arguments, sends one JSON request on stdin, and reads one JSON response on stdout. The adapter should communicate with your wallet, secret manager and durable store. QSB ships no secret-holding agent implementation.

```json
{"format":"qsb-agent-request-v1","operation":"credentials.get","context":{"baseUrl":"https://app.example","network":"mainnet","address":"…","publicKey":"…"},"input":null}
```

The adapter responds with exactly `{"result": value}` and exits zero. Nonzero exits, malformed responses and requests exceeding two minutes fail closed. Agent stderr is drained without being retained or echoed; never return secrets except the bearer credential requested for an authenticated header or the witness material the signed transaction reveals.

| Operation | Input | Result |
| --- | --- | --- |
| `credentials.get` | `null` | Session token or mainnet API key |
| `custody.confirmVault` | `{ vault }` | `true` after durable recovery verification |
| `authorizations.get` | `{ key }` | Stored string, or `null` |
| `authorizations.claim` | `{ key, value }` | `true` after the atomic durable claim |
| `custody.authorizeWithdrawal` | `WithdrawalSigningRequest` | Vault-authorized raw transaction hex: helper unsigned, or complete without a helper |
| `wallet.signPsbt` | `{ address, psbt, inputs }` | Signed PSBT as base64; never broadcast |
| `wallet.signMessage` | `{ address, message }` | BIP-322 signature as base64. Called only when the owner requires signed withdrawals: to change that setting, and for each new withdrawal |

`qsb --help` lists commands. `vault create --descriptor <file>` registers a public descriptor; `withdraw prepare <job> --out <file>` exports a public signing request; `withdraw assemble` obtains external authorizations. `withdraw cancel <vault>` and `withdraw fee <job>` are `withdrawals.cancel` and `withdrawals.feeStatus`. The CLI accepts no backup, seed, passphrase, raw-key or credential options and creates no session cache. `--home` stores only public pending-deposit records. Files are owner-only, flushed before success, and never overwritten. Exit codes: 0 success, 1 failed/refused/uncertain, 2 usage. `withdraw submit` displays the exact destination, payout, fee and txid and requires that txid as approval. `--approve-txid` bypasses terminal interaction and requires your own approval gate first. Non-interactive callers must supply it; the CLI never waits on their stdin for approval. Usage failures identify missing options or output-path problems, SDK and API failures expose only their public codes and fixed descriptions, and agent failures identify the failed operation without printing response payloads or stderr.

## Compatibility and validation

The public SDK has no `login()`, `token`, `apiKey`, `qsb`, backup or passphrase options. Move those responsibilities into the external providers. A vault already authorized through a backup-based client must have its existing intent and assembly bindings migrated to the shared external journal before use; never start it with an empty journal. Recovery verification and migration belong to the external manager.

Build with `npm run build -w @starknet-innovation/qsb-sdk`; run `node sdk/check-package.mjs` to pack, install outside the repository and check consumer declarations. The package includes public Config A validation sources and PQB notices. The public JavaScript entry points expose no secret-generation, seed-import, backup-decryption or test-key APIs and do not bundle local recovery helpers. Config A ships the shared manifest-checked Python sources, including generator internals, behind a facade that only validates public state, prepares public spends and reconstructs disclosed witness material. The API is handwritten; see [API.md](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.4/docs/API.md) for routes not wrapped by the SDK. Pass an existing empty directory to `node sdk/check-package.mjs` to retain the exact tested tarball.

Tests use a fake chain/miner, public synthetic material and, for orchestration flows, a public-planner double instead of an actual GPU solution. PQB public hit rejection and witness checks have separate component coverage, including seed-free replay of the archived public synthetic full solution. Config A facade coverage uses the real selected-preimage extraction and exact reconstruction with only the expensive puzzle predicate replaced; it rejects missing or altered preimages and edited scriptSig bytes. These tests are not a real solve, consensus acceptance, mainnet inclusion or an end-to-end funded withdrawal.
