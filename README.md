# QSB application

A web app, API and SDK for quantum-safe Bitcoin PQB vaults: vault secrets are generated and kept on the user's machine, a GPU search on a Runpod serverless endpoint solves the withdrawal puzzle, an independent CPU verifier re-checks every hit, and the user signs the withdrawal locally. Existing QSB Config A vaults stay readable; the deployment registers no new one and searches none.

Evaluating QSB for custody? Start with [QSB for custodians](docs/CUSTODIANS.md).

**Not a production release.** The service at https://qsbvault.app is open on Bitcoin mainnet, with no allowlist and no maximum amount, and it runs without production hardening. Two completed PQB withdrawals are on record, both from single-signer Ledger vaults ([Status](docs/STATUS.md#done)), and no external audit. Deposits are real bitcoin: use only small amounts you can afford to lose. [Status](docs/STATUS.md) describes the live settings and what's open. In this repository, the mainnet switches default to off.

For new SDK and CLI vaults, [external ECDSA signing](docs/PQB.md#external-ecdsa-signing) supports native 2-of-3 or a threshold provider’s group key alongside PQB. Browser vaults use a seed-derived key. That quorum covers the ECDSA key only. The PQB seed is a single-party secret, so if ECDSA is broken, no quorum protects the vault ([quorum limit](docs/PQB.md#quorum-limit)).

## What is included

- `src/`: React application: encrypted local backups, wallet integration, and staged signing and recovery flows.
- `server/`: the API (`server/app.ts`), the Workflows coordinator (a Cloud Run service), Firestore storage, chain and miner clients, and the exact-submit checks.
- [SDK examples](examples/sdk/README.md) include a runnable offline reference wallet with seed-derived, native 2-of-3 and MPC-shaped vaults, provider line counts and a live read-only rate query. Run `npm ci` and `npm run demo:sdk` with Node.js 22.13+.
- [`sdk/`](sdk/README.md): TypeScript SDK and `qsb` CLI for the same API. Key material, recovery storage, signing and credential management are supplied by external caller-owned providers.
- `src/pqb-core/`: the pinned MIT PQB generator and CPU reference; [PQB support](docs/PQB.md) describes custody, stages, completed-work accounting and release requirements.
- [`worker/gpu/`](worker/gpu/README.md): the GPU worker image, upstream's PQB grinder behind a Runpod serverless handler, built by `.github/workflows/grinder-image.yml` ([app / grinder boundary](docs/operator/GRINDER.md)).
- [`consensus/`](consensus/README.md): the offline Bitcoin Core script check run before a withdrawal is submitted.
- `contracts/`: versioned search contracts: `pqb-grinder-v1.json`, which the coordinator and the worker share, and the contracts the descriptors kept for old jobs name.
- [`terraform/`](terraform/README.md): the Google Cloud stack (project `qsb-app`, `europe-west2`, serving https://qsbvault.app). The Runpod endpoint is set up by hand ([Runpod endpoint](terraform/README.md#runpod-endpoint)).
- `ops/`: the one-time Google Cloud bootstrap for the GitHub deploy ([`github-gcp`](ops/github-gcp/README.md)) and the service fee key ([`service-fee-key`](ops/service-fee-key/README.md)).
- `scripts/`: vendoring, OpenAPI generation, the operator reconcile CLIs, the grinder image re-pin CLI, the GPU cap raise CLI and the script-reservation backfill.
- Optional service fee: the [Cloud KMS key tooling](ops/service-fee-key/README.md) in `ops/service-fee-key/` and the operator sweep in `scripts/service-fee.ts`.
- `tests/`: unit, browser and reference tests.

## How a withdrawal runs

1. The browser generates the vault locally. The SDK registers a public descriptor produced and durably backed up by an external key manager ([SDK custody](sdk/README.md#pqb-external-custody)). Both register only public data. The user signs the one deposit in their wallet, and the API relays it to MARA Slipstream. The user can choose to pay the optional USD 200 service fee, which qsbvault.app offers, in BTC as a second output of that deposit ([service fee](docs/API.md#service-fee)).
2. `POST /api/jobs` in `createApp` (`server/app.ts`) checks the served solver release, reserves the vault's outpoints atomically, writes the job and calls `startWorkflow`, which starts an execution of the `qsb-withdrawal` workflow (`server/workflow-start.ts`).
3. The workflow's `coordinateSearch` step calls the coordinator service (`terraform/workflow.tf`). The coordinator submits GPU work to the Runpod endpoint (`server/runpod.ts`), as many chunks at once as the endpoint's worker maximum allows (at most `workersMax`, 30, per withdrawal), polls them, and re-checks every hit with its own CPU reference (`server/pqb-reference.ts`). If the CPU refuses any candidate, the coordinator holds its chunk for operator review without applying a hit from that chunk. Before the first paid submission it reads the RTX 4090 price from Runpod and freezes it on the job; each withdrawal may reserve at most USD 100 of GPU worker time at that price (up to USD 300 after an audited operator raise), where every submission reserves a worker cold start, its execution timeout and the worker's idle wait after it. A temporary failure at its read-only chain identity check is retried; a persistent outage pauses the withdrawal and drains existing GPU jobs without repeating submissions.
4. Once solved, the browser assembles and signs the withdrawal locally. `POST /api/jobs/:id/submit` checks the exact spend, runs the offline Core check and posts it once to MARA Slipstream ([exact submission](docs/operator/EXACT-SUBMIT.md)).

The GPU search is upstream's grinder from `fireblocks-labs/pqb` at the commit `src/pqb-core/provenance.json` pins; the served release is derived from that pin ([app / grinder boundary](docs/operator/GRINDER.md), [PQB vaults](docs/PQB.md)). Crash loops and Runpod's own retries are outside the cap ([GPU capacity and spend](docs/operator/OPERATIONAL-RUNBOOK.md#gpu-capacity-and-spend)).

The deployed API (`server/cloud-run.ts`, on Cloud Run) serves mainnet only. The deploy-time switches `mainnet_enabled` and `exact_submit_enabled` gate funding, search and submission ([runbook](docs/operator/OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches)).

## Documentation

**For clients:**

- [QSB for custodians](docs/CUSTODIANS.md): what a vault protects against, costs, timing and current limits. Start here.
- [API](docs/API.md): the calls from deposit to withdrawal, errors, limits, events and webhooks, idempotency and API keys, with an [OpenAPI reference](docs/api/openapi.json) that has an example for every operation.
- [Key custody](docs/KEY-CUSTODY.md): who holds each key and credential, what the service receives, and what a custody manager must guarantee.
- [SDK and CLI](sdk/README.md): the TypeScript SDK and the `qsb` command.
- [Withdraw without the hosted service](docs/EXIT-ROUTE.md): the SDK's exit route, on your own GPU and miner connection.
- [PQB vaults](docs/PQB.md): constructions, external ECDSA signing, local seed custody, the search stages and independent reference checks.
- [Status](docs/STATUS.md): the live settings, the deployment, what's done and what's open.
- [First mainnet withdrawal](docs/FIRST-MAINNET-WITHDRAWAL.md): the on-chain record of the first deposit and withdrawal (#22).

**For operators and maintainers** ([`docs/operator/`](docs/operator/)):

- [Operational runbook](docs/operator/OPERATIONAL-RUNBOOK.md): switches, GPU capacity and spend, incidents, reconciliation and rollback.
- [API notes](docs/operator/API.md): serving, OpenAPI generation, error mapping, script reservations and how each API feature is built.
- [Operator credentials and Config A vaults](docs/operator/KEY-CUSTODY.md): the service's own credentials and who can use them.
- [Exact submission](docs/operator/EXACT-SUBMIT.md): how a signed withdrawal reaches the miner once.
- [App / grinder boundary](docs/operator/GRINDER.md): the pinned upstream grinder, the worker image, the served release and the search contract.
- [Google Cloud bootstrap](ops/github-gcp/README.md): what a project owner sets up before the first deploy, in order.
- [Browser safety check](docs/ci/BROWSER-SAFETY.md).

## Local development

Requires Node.js 22 or newer, npm, Python 3, and curl.

```sh
npm ci
npm run vendor
npm test
npm run typecheck
QSB_NETWORK=mainnet VITE_QSB_NETWORK=mainnet npm run build
```

The vendor step supplies the pinned sources the provenance tests and the browser's Python transaction builder need. Then start development. `mainnet` here is the network identity; it doesn't enable mainnet operations:

```sh
QSB_NETWORK=mainnet VITE_QSB_NETWORK=mainnet npm run dev
```

`vendor` downloads the Config A generator Python (three `config_a/pipeline` files) and its license from one pinned upstream commit, for `public/qsb`, then applies the checked-in patch. It also fetches each file listed in `src/pqb-core/provenance.json` from that file's upstream commit and fails if the vendored copy differs where no adaptation is listed, so it needs network access on every run. Review `scripts/vendor.py` and `scripts/patch_upstream.py` before running it. It doesn't require wallet secrets. The local API uses an in-memory store. Do not put a real backup, recovery phrase, or passphrase into an issue or pull request.

Unit and browser tests stub the wallet, chain, miner and GPU; they don't run a GPU search. The worker's own tests run upstream's grinder compiled for the CPU ([worker tests](worker/gpu/README.md#tests)). Browser tests also need Playwright's browser installed ([browser safety check](docs/ci/BROWSER-SAFETY.md)).

## Licensing and provenance

The [MIT license](sdk/LICENSE) covers original code in the SDK distribution and [SDK examples](examples/sdk/). See [third-party notices](THIRD_PARTY_NOTICES.md). No project-wide license has been selected for original application code yet. Existing third-party licenses remain in their respective directories. Public visibility alone does not provide a broad reuse license for the original application code.

Deployment settings, credentials, inventories, plans, customer data, signed transactions and wallet material are kept out of Git. The worker image contains upstream's prebuilt grinder binary; see the [third-party notices](THIRD_PARTY_NOTICES.md). The archived solver descriptor (`src/lib/releases/qsb-config-a-ranked-v2.json`) names a placeholder registry account, `000000000000`, and is not a deployable image.
