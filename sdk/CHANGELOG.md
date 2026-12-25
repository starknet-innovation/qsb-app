# Changelog

Changes to `@starknet-innovation/qsb-sdk` and the `qsb` CLI. Releases are GitHub prereleases tagged `sdk-v<version>`. While the version is `0.x`, any release may change the API; breaking changes are marked.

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
