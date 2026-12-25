# Changelog

Changes to `@starknet-innovation/qsb-sdk` and the `qsb` CLI. Releases are GitHub prereleases tagged `sdk-v<version>`. While the version is `0.x`, any release may change the API; breaking changes are marked.

## 0.1.0-rc.3

### Upgrading from 0.1.0-rc.2

1. **Check your authorization store.** It must accept any key. This release adds `qsb-deposit:mainnet:<scriptHash>` and, once an intent is cancelled, sequenced intent keys. A store that accepts only the old key shapes blocks deposits, and stops a cancellation halfway.
2. **Upgrade every process that shares the store together.** 0.1.0-rc.2 neither writes nor checks the deposit record, and refuses an intent that replaced a cancelled one. Don't cancel an intent or go back to 0.1.0-rc.2 while both versions are in use.
3. **Have the deposit outpoint ready for each vault funded with an earlier release** that has no saved withdrawal intent. Take it from your own records, not from the service, and pass it once as `funding` on the first `withdrawals.create`.
4. **Update a custody manager that reads the journal itself** to find the current intent, as described under Changed. `ExternalCustody`, `AuthorizationStore` and `WithdrawalSigningRequest` have the same shape as before.
5. **Branch on `QsbError.code`** where your code matched error messages. Several messages changed.

Signed withdrawals are off until an owner turns them on, so `Signer.signMessage` can wait.

### Added

- `withdrawals.cancel(vaultId)` and `qsb withdraw cancel` release a saved intent the service has no withdrawal for, so another can be created with a new fee or solver release. It is safe when the outcome of `create` is unknown. It needs a service with `POST /jobs/:id/cancel`.
- `withdrawals.feeStatus(jobId)` and `qsb withdraw fee` compare a withdrawal's fixed fee rate with the miner's minimum.
- `account.requireSignedWithdrawals(required)`, `account.signedWithdrawals()` and `qsb account signed-withdrawals [--require on|off]`: an owner can require their wallet's BIP-322 signature on each new withdrawal, so a session or API key alone can't create one. `Signer.signMessage` (agent operation `wallet.signMessage`) is optional and used only then. `withdrawals.create` signs when the service asks. It needs a service with `/account/signed-withdrawals`.
- `QsbError` with stable codes (`qsbErrorCodes`) for fee, resume, cancel and submission outcomes.
- `QsbExit` and `qsb exit start|problem|hits|restart|assemble` finish a PQB withdrawal without the hosted service, on your own GPU and miner connection ([guide](https://github.com/starknet-innovation/qsb-app/blob/sdk-v0.1.0-rc.3/docs/EXIT-ROUTE.md)). Its own error codes start with `exit_`. `exit.start` takes the deposit from the journal's deposit record when there is one, and refuses another `deposit`, or a saved intent with another deposit (`funding_mismatch`).

### Changed

- **Breaking for vaults funded without this release:** `deposits.submit` records the deposit's outpoint in the authorization store, under `qsb-deposit:mainnet:<scriptHash>`, before anything is sent. `withdrawals.create` spends only that output and refuses one the service names otherwise (`funding_mismatch`). For a vault with no record and no saved intent, pass the deposit you made as `funding: { txid, vout }` (`qsb withdraw create --funding <txid:vout>`) once; it is recorded only if it matches what the service reports, and until then `create` refuses with `funding_unrecorded`. A saved intent supplies the record itself, so resuming with the vault id alone still works. `deposits.prepare` refuses a vault with a recorded deposit (`deposit_recorded`), even after a submission the service reports as rejected. An older SDK sharing the store neither writes nor checks the record, so upgrade every process that shares it.
- **Breaking for authorization stores that check key shapes, and custody managers that read the intent key:** cancelling and replacing an intent uses new keys, `qsb-intent:mainnet:<scriptHash>:cancelled`, then `…:1`, `…:1:cancelled` and so on. The current intent is the last one without a `:cancelled` record. The assembly key is unchanged: a vault still authorizes one transaction. Upgrade every process that shares the store before cancelling: an older SDK refuses a replaced intent.
- `withdrawals.create` with the vault id alone returns a withdrawal the service already has, even if the fee minimum or solver release has changed since.
- `withdrawals.submit` checks the miner's minimum again after approval.
- `vaults.list()` reads `GET /vaults` a page at a time (`?limit=50&after=…`), and always returns `resendable`, `noDeposit` and `strayPayments`. Calls that need one vault read only that one (`?id=…`). An older server ignores these parameters and still works.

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
