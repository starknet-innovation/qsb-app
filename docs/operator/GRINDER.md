# App / grinder boundary

The GPU search is upstream's CUDA grinder from [fireblocks-labs/pqb](https://github.com/fireblocks-labs/pqb) (`grinder/`), at the commit [`src/pqb-core/provenance.json`](../../src/pqb-core/provenance.json) pins as `commit`. The same pin covers the vendored TypeScript generator and CPU reference ([PQB support](../PQB.md)). This repository holds the rest: the worker image that wraps the grinder ([`worker/gpu`](../../worker/gpu/README.md)), its build ([`.github/workflows/grinder-image.yml`](../../.github/workflows/grinder-image.yml)), the coordinator, the release registry and the independent CPU reference (`server/pqb-reference.ts`). No CUDA source or compiler is needed by `npm run vendor`, the tests, the frontend or the runtime image build.

The GPU receives only public parameters, returns untrusted hits, and can waste compute by omitting work. The coordinator re-checks every returned candidate with its own CPU reference before it uses one. A digest or a provenance attestation identifies an image; it doesn't prove its arithmetic or that it searched its whole range.

## Worker image

`grinder-image.yml` runs [`worker/gpu/build-image.sh`](../../worker/gpu/build-image.sh), which reads `commit` from `provenance.json`, resolves the image's two base images to digests and builds `worker/gpu` from them by digest, with the commit as `PQB_COMMIT`. The workflow pushes `ghcr.io/starknet-innovation/qsb-app-grinder` under a tag unique to the run, `<pqb commit>-<run id>-<run attempt>`, checks that the registry serves the digest buildx reported under that tag, and attests the image's build provenance by that digest. A deployment refers to the image only by digest; the tag just names the push. It runs only by manual dispatch from `main` with `legal_clearance_confirmed` set to true. A pull request that changes `worker/gpu/`, `provenance.json` or the workflow builds the image without pushing it. The image carries the pqb commit in its `io.starknet-innovation.qsb.pqb-commit` label and the resolved base images in `io.starknet-innovation.qsb.build-base` and `org.opencontainers.image.base.name`. The job summary prints the `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:<digest>` reference and the pqb commit a deployment sets as `grinder_image` (`QSB_GRINDER_IMAGE`) and `grinder_commit` (`QSB_GRINDER_COMMIT`).

After [legal clearance](../STATUS.md#open) covers the image at the revision on `main`, an operator runs **Publish the GPU worker image** on `main` and checks **Legal has cleared redistribution of this image**. The CLI equivalent is:

```sh
gh workflow run grinder-image.yml --repo starknet-innovation/qsb-app --ref main \
  -f legal_clearance_confirmed=true
```

A `starknet-innovation` organization administrator makes the package public after its first push. Runpod pulls the public package without a registry credential. The coordinator requires the endpoint's `registry` to be unset.

The image takes the grinder binary from upstream's shipped `grinder/bin/*.gz` only through upstream's own check, `pqb.grinderbin.shipped()`: the grinder sources must have the digest upstream pinned, and the binary the sha256 upstream pinned for them. This repository holds no digest of the binary. The image build, its start-up self-test and the job contract are in the [worker README](../../worker/gpu/README.md).

To check an image's provenance before using it:

```sh
gh attestation verify oci://ghcr.io/starknet-innovation/qsb-app-grinder@sha256:<digest> \
  --repo starknet-innovation/qsb-app \
  --signer-workflow starknet-innovation/qsb-app/.github/workflows/grinder-image.yml \
  --source-ref refs/heads/main \
  --deny-self-hosted-runners
docker buildx imagetools inspect ghcr.io/starknet-innovation/qsb-app-grinder@sha256:<digest> \
  --format '{{ json .Image.Config.Labels }}'
```

The label `io.starknet-innovation.qsb.pqb-commit` must be the commit in `provenance.json`.

## The served release

A deployment serves one release, `SOLVER_RELEASE_ID`. It is derived, not enrolled: `scripts/generate-solver-registry.mjs` builds it from `provenance.json` and [`contracts/pqb-grinder-v1.json`](../../contracts/pqb-grinder-v1.json) into `src/lib/releases/registry.generated.ts`, as a schema-4 descriptor:

| Field | Value |
| --- | --- |
| `id` | `pqb-grinder-v1-` followed by the SHA-256 of the compact JSON array `[grinderCommit, searchContract]` |
| `protocol` | `pqb-v1` |
| `generatorCommit` | the `v1` construction commit (`constructions.v1`) |
| `searchVersion`, `searchContract` | `pqb-grinder-v1` and the SHA-256 of its contract in canonical JSON |
| `grinderRepository`, `grinderCommit`, `kernelCommit` | upstream's repository and the pinned commit |

It has no image field. The image is a deployment setting, `QSB_GRINDER_IMAGE`, with the pqb commit it was built from, `QSB_GRINDER_COMMIT`. Terraform refuses a `grinder_commit` other than the commit `provenance.json` pins. Before every paid submission the coordinator submits nothing unless `QSB_GRINDER_COMMIT` is the served release's `grinderCommit` and the Runpod endpoint's image is exactly `QSB_GRINDER_IMAGE` ([runbook](OPERATIONAL-RUNBOOK.md#gpu-capacity-and-spend)). A withdrawal records the image of its first paid submission and makes later ones only on that image. The worker refuses a job whose `kernelCommit` isn't the commit its image was built from. The build manifest records the generated registry's ID. Terraform derives `SOLVER_RELEASE_ID` independently from `provenance.json` and `contracts/pqb-grinder-v1.json` and requires it to match the manifest ([Runpod endpoint](../../terraform/README.md#runpod-endpoint)). The release-ID prefix and the endpoint-ID and image patterns are in [`server/grinder-identifiers.json`](../../server/grinder-identifiers.json).

The release serves `v0` and `v1` PQB vaults: the grinder at this commit searches the `v1` pick2 table ([constructions](../PQB.md#constructions)). `deployedSolver()` (`server/solver-deployment.ts`) accepts only a schema-4 descriptor bound to its contract.

A withdrawal pins the served release when it is created. A request that omits `solverReleaseId` gets the served release; a different ID is refused (`solver_not_served`) before any reservation. At its first paid submission the withdrawal also records the deployed image, `grinderImage`, in the same conditional write as that submission's reservation. A later submission goes ahead only while the deployed image is that one; otherwise the withdrawal pauses and nothing is submitted, and records `grinderImageChanged`. Chunks it had in flight are drained, and one may have run on the new image: its range is credited only if the withdrawal had recorded a grinder binary (`grinderSha256`) and the chunk reports the same one ([grinder image](OPERATIONAL-RUNBOOK.md#endpoint-check)). A vault binds only its protocol and generator, so a deposit can be made whatever is served.

The Runpod `/run` API routes by endpoint ID and offers no conditional image pin. The coordinator checks the configured image before sending and before settling results. Operators must drain the endpoint and fence new work before editing its image, since a concurrent change could take effect between a configuration read and a paid request. [Runpod request options](https://docs.runpod.io/serverless/endpoints/send-requests#advanced-options)

## Search contract

`contracts/pqb-grinder-v1.json` is the contract between the coordinator (`server/pqb-search.ts`, `server/search-protocol.ts`) and the worker:

- **Rounds** (`round0`: 8 picks from 109 slots; `round1`: 9 picks from 101) are partitioned by prefix rank: unit `attempt` covers prefix ranks `[attempt × prefixChunk, …)` (`prefixChunk` 402,653,184 and 1,073,741,824). `round0` has 70 units and `round1` 174. The grinder searches them deterministically through its `--queue`.
- **Pinning** is a random search: the grinder draws pinning nonces at random, so a unit is a time budget (`seconds`, 300), not a nonce range. Its `workRange` is a unit counter. Pinning never runs out of units. A pinning hit is bound to no range; it is accepted only through the full CPU re-check.
- **Input digest.** The worker echoes `inputSha256`: the SHA-256 of the fields `inputDigest` names, joined with `"\n"`. The coordinator accepts an output only when it echoes the request token and digest it saved before the paid submission. This check also applies before a worker-reported failure counts as evidence that the unit stopped.

`tests/pqb-grinder-contract.test.ts` checks the contract's vectors against the partitioner and input digest. A changed partition needs a new `searchVersion`.

## Descriptors kept for old jobs

The descriptor files in `src/lib/releases` ([README](../../src/lib/releases/README.md)) name solver images built in `starknet-innovation/qsb-solver`. They stay byte-identical so jobs that pinned them can still be read and checked against their pin, but none is servable: each is schema 2 or 3, or the archived descriptor, and `deployedSolver()` accepts only schema 4.

| Descriptor | ID | Protocol |
| --- | --- | --- |
| `qsb-solver-pqb-aws-sm86-v0-2-0.json` | `pqb-ranked-v2-80d306ec74b0-bcc69b5d33ac` | PQB |
| `qsb-solver-pqb-aws-sm86-v0-1-0.json` | `pqb-ranked-v2-cfd99e384469-edce7a14b554` | PQB |
| `qsb-solver-combined-aws-sm86-v0-3-0.json` | `qsb-ranked-v2-40b5d9f9f741-6b4ac63b897c` | Config A |
| `qsb-solver-combined-aws-sm86-v0-2-0.json` | `qsb-ranked-v2-43c77084648a-e22afc720df1` | Config A |
| `qsb-solver-aws-v0-1-0.json` | `qsb-ranked-v2-aea823a49420-9e62d3c4eae0` | Config A |
| `qsb-solver-v0-1-0.json` | `qsb-ranked-v2-d72fb4fca0b6-badfcac297db` | Config A |
| `qsb-config-a-ranked-v2.json` | `qsb-config-a-ranked-v2-2791ed0` (archived; placeholder image account `000000000000`) | Config A |

`contracts/ranked-v2.json` and `contracts/pqb-ranked-v2.json` stay for the same reason: the registry generator derives these descriptors' contract hashes from them. An unfinished withdrawal pinned to one of these releases pauses with "This withdrawal's vault or pinned solver release isn't served by this deployment" and keeps its outpoint reservations.

## Changing the pin or the image

The upstream pin moves with `provenance.json` (`npm run vendor` checks the vendored generator files against that commit). A new commit or a changed canonical search contract gives a new release ID. A new upstream commit needs a new image. A withdrawal keeps the release it pinned and the image it first ran on: a resume can't move it to another, and once the deployment serves a different release or image it pauses with nothing submitted. Only a withdrawal on which its image produced nothing can be moved to the deployment's image at the same release, by an operator ([re-pin](OPERATIONAL-RUNBOOK.md#re-pin-a-withdrawal-to-the-deployments-grinder-image)). So every unfinished withdrawal is drained before anything changes:

1. **Drain.** Wait until no withdrawal is `queued`, `searching`, or `paused` with search left: each has reached `awaiting_authorization` or a final state. The deployment has no switch that refuses only new withdrawals, so agree a window with the owners. Reconcile every unknown submission ([runbook](OPERATIONAL-RUNBOOK.md#reconcile-an-unknown-gpu-submission)) **before** the pin moves: after it, the deployment no longer registers the old release, and `scripts/reconcile-submission.ts` refuses a withdrawal pinned to it with `UnsupportedSolverRelease`.
2. **Merge.** Change the upstream pin or search contract through a reviewed PR. The registry generator derives the new release. When the upstream pin moves, a deploy plan requires the new `grinder_commit`.
3. **Publish.** After legal clearance, dispatch `grinder-image.yml` on `main` as described above. Verify the image attestation and its `io.starknet-innovation.qsb.pqb-commit` label.
4. **Deploy.** Point the Runpod endpoint at the new image, set `grinder_image` to the same reference and `grinder_commit` to the new commit, and deploy the app from the merged commit. Until the endpoint and `QSB_GRINDER_IMAGE` match, the coordinator submits nothing.

A contract correction at the same upstream pin follows the same drain and deploy sequence. Build and publish an updated worker image when the correction changes worker behavior. A new image at the same release (a change under `worker/gpu/`) also requires a drain because a withdrawal that ran on the prior image pauses once the deployed image differs.
