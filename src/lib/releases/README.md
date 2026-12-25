# Solver descriptors

`registry.generated.ts` holds every solver release this app knows. `scripts/generate-solver-registry.mjs` writes it before tests, typechecking and builds; never edit it by hand. It contains:

- **The served release**, `grinderRelease`: a schema-4 descriptor derived from `src/pqb-core/provenance.json` and `contracts/pqb-grinder-v1.json`. Its ID uses the `pqb-grinder-v1-` prefix and the SHA-256 of the compact JSON array of the upstream commit and canonical contract digest. The descriptor identifies the upstream grinder, and the deployment sets its image through `QSB_GRINDER_IMAGE` ([app / grinder boundary](../../../docs/operator/GRINDER.md#the-served-release)).
- **The JSON files in this directory**, imported verbatim. Each names a solver image built in `starknet-innovation/qsb-solver`, or, for the archived `qsb-config-a-ranked-v2.json`, a placeholder image that isn't deployable. They are kept so jobs that pinned them can still be read and checked against their pin; none is servable, because `deployedSolver()` (`server/solver-deployment.ts`) accepts only schema 4 ([descriptors kept for old jobs](../../../docs/operator/GRINDER.md#descriptors-kept-for-old-jobs)).

Never edit a descriptor once it is enrolled, and keep `qsb-config-a-ranked-v2.json` byte-identical.

A new withdrawal pins the release the deployment serves (`SOLVER_RELEASE_ID`), and the job freezes the full descriptor and its fingerprint. There is no historical fallback: an unconfigured deployment serves no solver. The CPU verifier in this app checks every reported GPU hit.

Contract hashes in `src/lib/search-contracts.generated.ts` are derived by the registry generator from the JSON files in `contracts/`, never edited by hand.
