# PQB vaults

The browser's vault creation form creates PQB vaults. The SDK registers an externally generated public descriptor with `vaults.create({ name, descriptor })`, where `descriptor.config` is `"PQB"`; the CLI uses `qsb vault create --name <name> --descriptor <public-file>`. They are the only vaults the service registers and takes deposits into (`vault_not_served` refuses a Config A vault). Deposits are never bound to a solver release.

## Local custody and assembly

[`src/lib/pqb.ts`](../src/lib/pqb.ts) generates a fresh 32-byte seed locally. By default the PQB generator derives its shared HORS table, menu signatures and ECDSA co-signature key from that seed. Default recovery state is `{ "config": "PQB", "seed": "..." }`, plus `"version"` for any construction after `v0` (see below); adoption rebuilds the real-puzzle script from it with that construction. The encrypted backup and passphrase stay with the user. The browser performs generation, recovery validation and assembly in its local Web Worker; the SDK and CLI receive only public descriptors and signed witness material from caller-owned external providers. The external manager holds seeds, wallet/private co-signature keys, recovery storage and credentials; the SDK never decrypts backups or imports a seed. Dropping references does not guarantee zeroization.

## External ECDSA signing

A custody manager selects a policy before creating a v1 vault through the SDK or CLI. The web app creates standard vaults. A funded script cannot be upgraded in place. Generate a fresh seed for every vault.

| Public policy | Bitcoin checks alongside PQB | Required recovery material |
| --- | --- | --- |
| Absent | One signature from the seed-derived key | Default seed backup |
| `{ kind: "native", keys: [key1, key2, key3] }` | Two signatures in script key order via CHECKMULTISIGVERIFY | PQB backup and any two independent signers |
| `{ kind: "mpc", groupKey: key }` | One signature under the group public key | PQB backup and the provider’s quorum and recovery procedure |

Keys are lowercase compressed secp256k1 hex. Sort native keys lexicographically and verify separate ownership. The native script publishes all three keys. The service receives the MPC group key at registration. Bitcoin and QSB cannot tell how the group signature was produced. The caller supplies a threshold provider with distributed key generation, approval, signing and share recovery. Neither policy puts a quorum on the PQB seed: see [quorum limit](#quorum-limit).

Use [the local generator and assembler](../src/lib/pqb.ts) only inside the trusted manager. These functions handle secrets and are excluded from the public SDK.

1. Call `generatePqb(policy)`. Protect `stateJson` (seed, version and public policy) separately from signer recovery material. Rebuild with `adoptPqb(stateJson)`, compare the complete public descriptor, verify signer recovery and retain the shared authorization journal. Pass only `{ config: "PQB", scriptHex, scriptHash, publicStateJson }` to the SDK.
2. On `authorizeWithdrawal`, compare the request to the recovered descriptor and independently verify the previous outputs, fee, destination, input layout and solution. Recompute the legacy SIGHASH_ALL digest from the unsigned transaction, vault input index and full script. Compare with `pqbCosign.sighashAll`. Bind the exact request durably before approving. Never sign an unverified digest.
3. Collect two native signatures in key order or one group signature. Each is low-S DER plus the `01` sighash byte, hex encoded. Call `assemblePqb(stateJson, manifest, solution, signatures)`. The assembler rechecks the solution and signatures and adds the empty native dummy. Persist the exact returned bytes before release and return those same bytes on retries, including for randomized signers.

The generator commit identifies the upstream puzzle parameters. The script hash and public-state hash bind the local signing extension. The SDK pins every confirmed PQB public-state hash in the shared authorization store. If the pin is missing, custody must confirm the complete descriptor before paid work, even if the service reports no policy. This check cannot restore lost one-time authorization history. Native adds 80 script bytes and 41 bytes to the withdrawal scriptSig bound. Both layouts use the same search contract. Local component tests do not establish a completed search, miner acceptance or mainnet settlement for these policies.

### Quorum limit

A native or MPC policy puts a quorum on the ECDSA key only. The PQB seed, which derives every PQB secret in the vault (the HORS preimages and the menu signatures), stays a single-party secret: whoever holds it, or rebuilds it from split backups, can produce the whole PQB part of any withdrawal alone. If ECDSA is broken, which is the case PQB exists for, no quorum protects the vault. Splitting the seed for storage protects backups, not the moment of signing.

## Constructions

A vault's construction is the generator parameter set that turns its seed into a script. The vendored generator builds two:

| Construction | Generator commit | Table gadget | Where it is recorded |
| --- | --- | --- | --- |
| `v0` | `eccdd09` | stride-3: `D_j`, `F_j = 1`, `C_j` | No `version` field: every vault made before constructions were versioned |
| `v1` | `82c7cba` | pick2: `D_j`, `C_j` | `"version": "v1"` in recovery and public state. The PQB Ledger app builds this one. |

The vendored generator is pinned to upstream `e99da3d`, whose generator files are byte-identical to `82c7cba`; `82c7cba` is the `v1` identity that vaults and descriptors record. New vaults use `v1`, the latest. `v0` is never written out, so earlier backups and vault records keep their exact bytes. A vault's `configuration.generatorCommit` is its construction's commit. Both constructions have the same search stage shapes (menu sizes and widths, subset sizes, table size and key encodings; the menus themselves differ), so the search, problem builder and CPU reference don't depend on the construction beyond the vault's script. A PQB solver release naming either commit can search `v0` vaults. A `v1` vault also needs a kernel that searches its pick2 table, whose deletion boundaries are 21 bytes apart; the served grinder release names `82c7cba` and serves both. One seed gives the same HORS secrets and default co-signature key under every construction, so registration refuses a PQB vault that pushes a HORS commitment another of the same wallet's registered PQB vaults pushes (`vault_secrets_reused`; not atomic with a concurrent registration), and the SDK checks the same before registering. Across wallets, the custody manager must prevent reuse.

The public vault contains the script, its dummy-signature table, the three menus as curve points and, after v0, its construction `version`. Strict allowlists reject private or unknown public-state fields. The ordered dummy-signature table must match the table pushes in the actual locking script, in the construction's gadget layout; reordered or mutated entries are refused at registration and public problem construction. Menu signature scalars and the seed never enter search requests. A signed withdrawal intentionally discloses 17 selected HORS preimages, three selected menu signatures, the ECDSA signature and its public key or two native signatures. The seed, private co-signature key and unrevealed witness material remain local. See [key custody](KEY-CUSTODY.md).

Before assembling a witness, the local client re-derives all three solved digests, checks strict DER and the SIGHASH_SINGLE exclusion, reconstructs the selected indices and compares the complete solution. Assembly uses version 1 and the approved single output, with either helper input 0 and vault input 1, or, for a withdrawal created without a helper, the vault as the only input paying the fee. The search, pinning (`nSequence` and `nLockTime`) and both rounds run over that exact layout, so a solution for one layout can't authorize the other. For every signing mode the assembler checks the key layout against the locking script and verifies each co-signature before constructing the witness. Each PQB co-signature uses SIGHASH_ALL over the exact transaction; with no helper the ECDSA gate fixes the destination, amount and fee. The web app creates and authorizes only withdrawals with a helper. The browser binds its signing backup before helper signing. The SDK requires an external shared durable journal: an exact intent before paid work, public template/solution before disclosure, and returned assembly bytes before helper signing. The external manager independently enforces one-time use before releasing material. The SDK verifies the returned witness stack, hashes and every signature, then verifies the helper-wallet signature, if any, and exact spend. Without a helper the external manager returns the complete one-input transaction; the signing request's `pqbStart` carries what a device such as the PQB Ledger app rebuilds it from: `sequence`, `locktime`, the 8 round-0 and 9 round-1 indices and the three menu picks. The service runs its offline Bitcoin Core interpreter on the final signed bytes. See the [external custody contract](../sdk/README.md#pqb-external-custody).

## Search and release selection

A deployment serves one release, `SOLVER_RELEASE_ID`, derived from the upstream grinder commit and canonical search contract as `pqb-grinder-v1-<64 hex>` ([app / grinder boundary](operator/GRINDER.md)). `/config` returns its `solverProtocol` (`pqb-v1`) as well as `solverReleaseId`. A withdrawal requires the served release's protocol and generator to match its vault. The job pins that descriptor. The deployment serves PQB vaults only: it registers no Config A vault and creates no Config A withdrawal.

The coordinator, called by the withdrawal workflow (Cloud Workflows), runs the search on a Runpod serverless endpoint, with the same reservations, unknown-submission reconciliation and GPU spend caps as every withdrawal ([runbook](operator/OPERATIONAL-RUNBOOK.md#gpu-capacity-and-spend)). Its CPU reference, `server/pqb-reference.ts`, runs inside the coordinator: it builds the public problem from the vault and approved manifest, and re-checks every returned candidate. All deployment bundles are hashed in the build manifest.

| App job stage | Worker stage | Search |
| --- | --- | --- |
| `pinning` | `pinning` | a 300-second random search per unit (`nSequence` and `nLockTime`) |
| `round1` | `round0` | 8 picks from 109 live slots, partitioned by prefix rank into 70 units |
| `round2` | `round1` | 9 picks from the remaining 101 slots, partitioned by prefix rank into 174 units |

`contracts/pqb-grinder-v1.json` is the worker contract ([search contract](operator/GRINDER.md#search-contract)). Its hash is generated from the source file with Python canonical JSON.

The worker accepts only the fields of its [job input](../worker/gpu/README.md#job-input), including `problemBase64`, `problemSha256` and the packet the problem is derived from; it re-derives the problem from the packet and refuses a mismatch. All of it is public. The app binds every response to its request token and input digest, manifest, kernel commit, worker stage, attempt and exact assigned range. A completed round unit must report exactly its range's trial count, and its gate-hit count must satisfy `abs(gateHits - mean) <= 6 * sqrt(mean) + 6` with `mean = trials / 2^24`: this detects grossly incomplete or anomalous work; it doesn't prove complete enumeration. A completed pinning unit must report at least one trial. Every returned candidate is re-derived on the CPU through the canonical transaction and FindAndDelete path before a solution is selected. A round candidate outside its unit's range is refused. A pinning unit has no range: its candidate is accepted only by that CPU check. Both sides exclude the SIGHASH_SINGLE class for every construction. The packet the worker receives (`packetJson`, from `pqbPacket` in `src/lib/pqb.ts`) carries no `single_class_filter` or `puzzle_tail`, so upstream's `rules.packet_filter_needed` keeps the filter on in the worker's `HitChecker`, as `packetFilterNeeded` (`src/pqb-core/grind.ts`) does in the CPU check. Upstream's own packets turn the filter off for `v1` stages whose puzzle check ends in an empty-key OP_CHECKSIG; here those digests, one in 32, are refused on both sides, which costs search time, not safety. If the CPU refuses any candidate, the unit pauses for operator review, receives no credit and contributes no hit ([runbook](operator/OPERATIONAL-RUNBOOK.md#stopped-work-units)). Hybrid key encodings are accepted where this PQB configuration permits them, under consensus rules. Miner acceptance is still checked on the final signed transaction.

Each pinning intent atomically advances a durable high-water mark before its paid submission, so after an empty round re-pinning starts beyond every submitted pinning unit, including parallel units that completed before the winning hit. Empty complete round units advance contiguously. When an entire round is empty and its paid chunks have drained, the coordinator discards that pinning solution and continues with the next pinning unit. Verified alternatives from that pinning unit are not retained. A new search epoch prevents a superseded slot from being credited. GPU-time reservations survive re-pinning. An interrupted unit is not credited; an unknown paid submission requires operator reconciliation and is never automatically resubmitted.

## Source and evidence

[`src/pqb-core/provenance.json`](../src/pqb-core/provenance.json) pins the Fireblocks source and lists the imported generator/reference files. It records the v0 parameters, transaction and input selection, and local external signing adaptations. Default v1 scripts retain the upstream bytes. `constructions` names the commit of each construction. The MIT license and upstream notices accompany the source, frontend distribution and SDK package. The same `commit` pins the grinder the worker image runs ([app / grinder boundary](operator/GRINDER.md)).

Synthetic and mainnet searches have run on RTX 4090s. Status lists the one completed PQB mainnet withdrawal on record ([Done](STATUS.md#done)) and the flows without one ([Open](STATUS.md#open)). The worker's tests run upstream's `grind.cu` compiled for the CPU (`-DQG_EMU`) through the handler to check the handler and the contract ([worker tests](../worker/gpu/README.md#tests)).

`tests/fixtures/pqb-reference.json` (`v0`) and `tests/fixtures/pqb-reference-v1.json` (`v1`) contain only public synthetic data that has never held funds. Each was generated by the independent Python reference at that construction's commit, for the app's two-input layout. Regenerate one from a clean checkout of the commit its construction names:

```sh
python3 scripts/pqb-reference-fixture.py /path/to/fireblocks-labs/pqb v1
npm test -- tests/pqb.test.ts tests/pqb-construction.test.ts tests/pqb-protocol.test.ts
```

These checks cover exact script bytes, public problem bytes, sighashes and trial digests on all stages, strict predicates, co-signature construction and coordinator state transitions. Coordinator positive-hit tests stub the CPU verdicts. They do not constitute a full solve, native GPU execution, Bitcoin Core acceptance of a solved PQB withdrawal, miner acceptance or an end-to-end spend. Separately, the deployment build runs Bitcoin Core's script interpreter on a solved synthetic two-input `v0` withdrawal and a one-input `v1` withdrawal confirmed on mainnet ([consensus tests](../consensus/README.md#build-and-test)). Neither test covers an external signing policy. No mainnet switch is enabled by this support.
