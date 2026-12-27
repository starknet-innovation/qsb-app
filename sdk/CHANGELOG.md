# Changelog

Changes to `@starknet-innovation/qsb-sdk` and the `qsb` CLI. Releases are GitHub prereleases tagged `sdk-v<version>`. While the version is `0.x`, any release may change the API; breaking changes are marked.

## Unreleased

- The client checks the shape of each service answer it reads (configuration, rates, payment outputs, vaults, deposit status, withdrawals, the signed-withdrawal setting and submission) before using it, and throws an error naming the route when one isn't recognized. Fields it doesn't read still pass through.

## 0.1.0-rc.4

### Upgrading from 0.1.0-rc.3

Journals, pending and prepared deposits, saved withdrawal intents and exit files written by 0.1.0-rc.3 keep working, also with a withdrawal under way, except for a vault refused in step 3. If 0.1.0-rc.3 already started an assembly, the journal doesn't hold its solution: keep the last exit file, or finish the hosted withdrawal. Coming from 0.1.0-rc.2, follow [its steps](#upgrading-from-010-rc2) too.

1. **Check that your authorization store accepts the new key.** It is the current intent's key plus `:solved`, with a public value of about 1 KB. `get` must return nothing while the key isn't held. A store that refuses the key or the size stops `withdrawals.assemble` and `exit assemble` before your custody is called, and one that refuses to read it also stops preparing, submitting and cancelling.
2. **Upgrade every process that shares the store together.** 0.1.0-rc.3 ignores the kept result, so it could still cancel an intent whose assembly this release has started.
3. **Check your vaults' descriptors.** This release refuses one whose public state doesn't use its construction's constants (`PQB menu does not use its construction's constant.`). Descriptors from this repository's generator pass. If one of yours is refused, don't deposit into that vault or authorize anything for it until you have compared its descriptor with one rebuilt from your recovery material.

### Added

- `QsbExit.release` and `qsb exit release --state <exit file>` release a saved intent without the hosted service, after the caller approves it by its payout, so `exit start` can claim new terms. It is refused once the vault's one assembly has started. A hosted withdrawal for the released intent keeps the deposit reserved at the service. Never release while an assembly may be running anywhere.

### Changed

- The journal keeps the public solved result a vault's one assembly is made from, under the current intent's key plus `:solved` (for example `qsb-intent:mainnet:<scriptHash>:solved`), just before binding the assembly. `withdrawals.assemble` and `exit assemble` then use that result whatever solution the service or an exit file offers, so a custody call that failed (an unplugged device, a rejection, a crash) can be retried with the same solution, through the exit route if the service is gone. `withdrawals.prepare` returns it too. Once a result is kept, cancelling, `exit problem` and `exit restart` are refused. An assembly an earlier release bound keeps its own solution.
- The SDK checks each stage's menu constant in a PQB vault's public state, wherever the construction fixes it, and refuses a vault whose constant differs.

## 0.1.0-rc.3

### Upgrading from 0.1.0-rc.2

1. **Check your authorization store before upgrading, above all with a withdrawal in progress.** It must accept any key in both `get` and `claim`, and return nothing for a key it doesn't hold. This release reads `qsb-deposit:mainnet:<scriptHash>` and `qsb-intent:mainnet:<scriptHash>:cancelled` for ordinary withdrawals, and adds numbered intent keys after a cancellation. A store that accepts only the old keys can block deposits, stop withdrawals from being created, resumed, signed or submitted, and stop a cancellation halfway.
2. **Upgrade every process that shares the store together, and don't go back.** The new records are permanent, and 0.1.0-rc.2 ignores them. It can't continue a vault whose intent was cancelled. It could also prepare a second deposit for a vault that already has a recorded one, and this release would then refuse to withdraw that second deposit.
3. **Have the deposit outpoint ready for each vault that has no deposit record and no saved withdrawal intent.** This applies to vaults funded with an earlier release, including a deposit signed there and resent with `deposits.resubmit`. It also applies when you cancel an intent from an earlier release without resuming it first. Take the outpoint from your own records, not from the service, and pass it once as `funding` on the first `withdrawals.create`. A deposit made with the SDK pays the vault at output 0.
4. **Keep `pendingDeposits` durable, and keep each prepared deposit until its deposit confirms.** Once `deposits.submit` has recorded a deposit, the vault takes no other. If you lose the signed bytes, call `deposits.resubmit` first: it resends the service's copy if there is one. If the service has none, because the bytes never arrived or the miner rejected them, sign the same prepared deposit again and submit it. It must still meet the miner's minimum, and its inputs must be unspent. Without the prepared deposit either, that vault can't be used. Never discard a vault's recovery material while its deposit may still confirm.
5. **Update a custody manager that reads the intent key or keeps its own rule of one intent per vault.** After a cancellation it must accept the replacement intent, as described under Changed. It must still authorize only one transaction per vault. `ExternalCustody`, `AuthorizationStore` and `WithdrawalSigningRequest` have the same shape as before.
6. **Branch on `QsbError.code`** where your code matched error messages and the error has a code. Several messages changed.

Signed withdrawals are off until an owner turns them on, so `Signer.signMessage` can wait.

### Added

- `withdrawals.cancel(vaultId)` and `qsb withdraw cancel` release a saved intent the service has no withdrawal for, so another can be created with a new fee or solver release. It is safe when the outcome of `create` is unknown. It needs a service with `POST /jobs/:id/cancel`.
- `withdrawals.feeStatus(jobId)` and `qsb withdraw fee` compare a withdrawal's fixed fee rate with the miner's minimum.
- `account.requireSignedWithdrawals(required)`, `account.signedWithdrawals()` and `qsb account signed-withdrawals [--require on|off]`: an owner can require their wallet's BIP-322 signature on each new withdrawal, so a session or API key alone can't create one. `Signer.signMessage` (agent operation `wallet.signMessage`) is optional and used only then. `withdrawals.create` signs when the service asks. It needs a service with `/account/signed-withdrawals`.
- `QsbError` with stable codes (`qsbErrorCodes`) for fee, resume, cancel and submission outcomes.
- `qsb deposit prepare --service-fee-address <address>` refuses a service-fee quote that pays any other address, as `serviceFee.address` already does in the SDK.
- `QsbExit` and `qsb exit start|problem|hits|restart|assemble` finish a PQB withdrawal without the hosted service, on your own GPU and miner connection ([guide](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.3/docs/EXIT-ROUTE.md)). Its own error codes start with `exit_`. `exit.start` takes the deposit from the journal's deposit record when there is one, and refuses another `deposit`, or a saved intent with another deposit (`funding_mismatch`).

### Changed

- **Breaking for vaults funded without this release:** `deposits.submit` records the deposit's outpoint in the authorization store, under `qsb-deposit:mainnet:<scriptHash>`, before anything is sent. `withdrawals.create` spends only that output and refuses one the service names otherwise (`funding_mismatch`). For a vault with no record and no saved intent, pass the deposit you made as `funding: { txid, vout }` (`qsb withdraw create --funding <txid:vout>`) once; it is recorded only if it matches what the service reports, and until then `create` refuses with `funding_unrecorded`. A saved intent supplies the record itself, so resuming with the vault id alone still works. `deposits.prepare` refuses a vault with a recorded deposit (`deposit_recorded`), even after a submission the service reports as rejected. An older SDK sharing the store neither writes nor checks the record, so upgrade every process that shares it.
- **Breaking for authorization stores that check key shapes, and custody managers that read the intent key:** cancelling and replacing an intent uses new keys, `qsb-intent:mainnet:<scriptHash>:cancelled`, then `…:1`, `…:1:cancelled` and so on. The current intent is the last one without a `:cancelled` record. The assembly key is unchanged: a vault still authorizes one transaction. Upgrade every process that shares the store before cancelling: an older SDK refuses a replaced intent.
- `withdrawals.create` with the vault id alone returns a withdrawal the service already has, even if the fee minimum or solver release has changed since.
- `withdrawals.submit` checks the miner's minimum again after approval.
- The CLI writes control, invisible and direction-changing characters in what it prints as `\uXXXX` escapes, so text from the service can't change what the terminal shows. JSON output keeps the same value. Nothing changes for custodians upgrading.
- `vaults.list()` reads `GET /vaults` a page at a time (`?limit=50&after=…`), and always returns `resendable`, `noDeposit` and `strayPayments`. Calls that need one vault read only that one (`?id=…`). An older server ignores these parameters and still works.
- When a command fails with a `QsbError`, the `qsb` CLI's error message now starts with its code, and any API code follows on a later line. `withdraw submit` and `exit start` can write the terms to review to stderr first, so search for the code instead of reading the first line. Exit codes are unchanged.

## 0.1.0-rc.2

### Added

- Native 2-of-3 and MPC group-key signing for PQB v1 vaults. A public `policy` in `publicStateJson` selects the mode, and the `PqbPolicy` type is exported. 0.1.0-rc.1 refuses these vaults with `Unrecognized key: "policy"`. The quorum covers the ECDSA key only; the PQB seed stays a single-party secret ([details](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.2/docs/PQB.md#external-ecdsa-signing)).
- `WithdrawalSigningRequest.pqbCosign` carries the policy and the SIGHASH_ALL digest for the external quorum to rebuild, check and sign.
- The reference wallet runs a seed-derived, a native 2-of-3 and an MPC-shaped vault. One local key stands in for the MPC group.
- This changelog ships in the package.

### Changed

- **Breaking for custody providers:** the SDK pins every PQB vault's confirmed public-state hash in the shared authorization store, under `qsb-policy:mainnet:<scriptHash>`. For a vault without a pin, including one registered with 0.1.0-rc.1, `custody.confirmVault` also runs before deposit submission, withdrawal creation and signing preparation. It must compare the complete descriptor, including whether a policy is present. A pin that differs from the vault stops the operation.
- The fee of a native 2-of-3 withdrawal covers its larger input.

## 0.1.0-rc.1

- First prerelease: public transaction planning and validation, external custody, signing, credential and journal providers, the `qsb` CLI, and a runnable reference wallet. MIT licensed.
