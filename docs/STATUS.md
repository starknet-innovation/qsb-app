# Status

The code in this repository searches with upstream's PQB grinder on a Runpod serverless endpoint (RTX 4090 only) and serves PQB vaults only. It runs in the Google Cloud project `qsb-app` in `europe-west2`, serving the web app and API at https://qsbvault.app ([terraform/README.md](../terraform/README.md)).

**The service is open on Bitcoin mainnet.** Anyone with a supported wallet can deposit and withdraw. It isn't a production release: two completed PQB withdrawals are on record, both from single-signer Ledger vaults ([Done](#done)), and no external audit. Deposits are real bitcoin, so use only small amounts you can afford to lose. What remains to be confirmed is under [Open](#open).

## Live service

`GET https://qsbvault.app/v1/config` and `/v1/service-fee` reported this on 25 December 2026. The endpoints are the source of truth:

| Setting | Live value |
| --- | --- |
| Mainnet deposits and GPU search (`operationsEnabled`) | On |
| Submission to the miner (`exactSubmitEnabled`) | On |
| Owner allowlist (`ownerLimits.allowlist`) | None |
| Per-owner limits on active withdrawals and GPU time (`ownerLimits`) | None |
| Maximum deposit amount (`maxBtc`) | None |
| Service fee (`serviceFeeAddress`, `/v1/service-fee`) | Offered: optional, USD 200, paid in BTC with the deposit |
| API keys (`apiKeysEnabled`) | Off |

The USD 200 service fee is opt-in and not enforced: paying it or not changes nothing else ([API](API.md#service-fee)). Each withdrawal's GPU spend is capped separately ([Decisions](#decisions)).

## Deployment

- **Project and region.** One Terraform stack in `qsb-app`, `europe-west2`: the Cloud Run services `qsb-api`, `qsb-coordinator` and, when enabled, `qsb-webhooks`, all on one image by digest; the `qsb-withdrawal` workflow; Firestore records; Secret Manager; the static web app in Cloud Storage behind a global load balancer with Cloud CDN. Its state is at `gs://qsb-app-tfstate/qsb/main`.
- **Setup.** A project owner runs the bootstrap, adds the secret values, sets up DNS, uploads the tfvars, configures GitHub and runs the first apply ([ops/github-gcp](../ops/github-gcp/README.md#set-up-a-new-deployment)).
- **Deploys.** With the repository variable `QSB_GCP_DEPLOY_ENABLED` set to `true`, `.github/workflows/deploy.yml` plans each push to `main` and applies after an approval on the `qsb-deploy` environment ([terraform/README.md](../terraform/README.md#deploy-from-github)). The first apply is a project owner's, run locally after the bootstrap in [ops/github-gcp](../ops/github-gcp/README.md) ([terraform/README.md](../terraform/README.md)).
- **Switches.** An uncached `GET /api/config` reports the mainnet and submit switches. Approvals and switch changes are recorded in the private deployment record, not in Git ([runbook](operator/OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches)). In Terraform, both switches, API keys, the scheduled webhook dispatcher, the per-owner limits and the optional service fee default to off; [Live service](#live-service) lists what the deployment reports; it doesn't report the dispatcher.
- **Worker image.** `.github/workflows/grinder-image.yml` publishes the image to GHCR from `main` and attests its build provenance ([app / grinder boundary](operator/GRINDER.md#worker-image)). The [publication runs](https://github.com/starknet-innovation/qsb-app/actions/workflows/grinder-image.yml) give each image's digest. PR CI builds the image without publishing it when a PR changes the worker, the provenance pin or that workflow.

## Decisions

- One pipeline: the Workflows coordinator. QSB runs on mainnet only.
- GPU work runs on one Runpod serverless endpoint, RTX 4090 only, with no other provider and no fallback. The search is upstream's grinder from `fireblocks-labs/pqb` at the commit `src/pqb-core/provenance.json` pins ([app / grinder boundary](operator/GRINDER.md)).
- PQB only: the deployment registers no Config A vault and takes no deposit into one ([API](API.md#vault-protocols)).
- At most USD 100 of reserved GPU worker time (cold start, execution timeout and idle wait of each submission) per withdrawal, at the RTX 4090 price read from Runpod once and frozen on the job, or up to USD 300 after an audited operator raise ([runbook](operator/OPERATIONAL-RUNBOOK.md#spend-cap)).
- No test chains: testing happens on mainnet with small deposits. Before submit, an offline consensus check runs Bitcoin Core's script interpreter on the exact signed transaction (#20).
- One deposit per vault. The server reserves each vault's script on the deployment, by any address, and refuses a script another vault has reserved or one already paid on chain ([API](API.md#vault-registration)). It flags a payment to a vault's script beyond its deposit, and no withdrawal spends it ([API](API.md#stray-payments)).

`AGENTS.md` lists these with the funds-safety invariants.

## Done

- The first mainnet deposit and withdrawal (#22), from a Config A vault on an earlier deployment of this app. The on-chain record is in [FIRST-MAINNET-WITHDRAWAL.md](FIRST-MAINNET-WITHDRAWAL.md).
- One PQB v1 vault round trip on mainnet through qsbvault.app, 4–5 December 2026: a deposit and a one-input withdrawal with a Ledger Nano S Plus and a private build of the Ledger web app. The [pilot record](https://github.com/starknet-innovation/webapp-ledger-qsb#mainnet-ledger-pilot) links both transactions.
- A second PQB v1 round trip on mainnet through qsbvault.app, in December 2026: a deposit and a one-input withdrawal with a Ledger Nano S Plus, the public Ledger web app and the published SDK 0.1.0-rc.2. An operator had to raise the Runpod endpoint's maximum workers before its search could start. The search then took 63 GPU jobs, none failed, over 96 minutes.
- Phases 1 and 2 of the non-custodial API and SDK (#85): `/v1`, the OpenAPI spec, scoped API keys, per-owner limits, signed webhooks, and the TypeScript SDK and `qsb` CLI ([API](API.md)).
- Each deposit's QSB version, deposit outpoint, status and flagged stray payments, in the vault list and an export (#27).

## Open

**To confirm for the live service:**

1. **Service fee.** The fee is on offer. Charging it needs a legal and tax review. Turning the fee off is `service_fee_enabled = false` and a deploy ([terraform/README.md](../terraform/README.md#service-fee-key)).
2. **Worker image, legal.** The worker image redistributes upstream's prebuilt grinder binary (MIT, Fireblocks), built with NVIDIA's CUDA toolkit, on NVIDIA's CUDA base image. The image carries upstream's `LICENSE` and `THIRD_PARTY_NOTICES.md` in `/opt/qsb/licenses/pqb/`; it adds nothing for the Python dependencies or the CUDA base image beyond what they ship with. The publication workflow runs only when its operator checks that legal has cleared redistribution; the clearance itself isn't recorded in this repository. It needs to cover publishing the image on GHCR, as the public package Runpod pulls, and what else must accompany it ([third-party notices](../THIRD_PARTY_NOTICES.md)).
3. **Runpod account.** Keep the endpoint at a maximum of eight workers pending Runpod support's explanation of the measured concurrency ceiling ([Runpod endpoint](../terraform/README.md#runpod-endpoint)), and set a spend limit or alert in the Runpod account. Neither setting is visible from this repository.

**To check on the deployment:**

- **Caller records.** The API's access line records the caller's address as the second-to-last `X-Forwarded-For` entry, the address the load balancer received the request from ([runbook](operator/OPERATIONAL-RUNBOOK.md#who-called-the-api)). Until the check below passes, treat the logged address as unverified. The check sends a request through the load balancer to a path only it uses (for example `/v1/caller-check-<random>`, which answers 404 and is still logged), with its own made-up `X-Forwarded-For: 192.0.2.1`, and finds its line by that path. The logged `caller.address` must be the checker's real address, not `192.0.2.1`, and `requestId` must be the trace ID of Cloud Run's request entry for the same request. If either shows the value sent, or is missing, remove that field from `server/cloud-run.ts`.
- **More complete withdrawals.** The two Ledger round trips ([Done](#done)) are the only completed PQB withdrawals on record. None is recorded from the browser wallet flow, with its two inputs, or from a 2-of-3 or threshold-signed vault. The largest round chunks took 199–219 seconds on RTX 4090s with synthetic inputs, within the 360-second grind limit. Record each such first withdrawal and check its `usage` against those measurements ([runbook](operator/OPERATIONAL-RUNBOOK.md#measured-gpu-usage)).
- **Runpod's automatic retries.** Check whether Runpod retries a failed serverless job on its own (the endpoint health reports a `retried` count). The coordinator reserves one execution timeout per submission; a retry would run the same request again, outside that reservation.
- **Price source.** The coordinator reads the RTX 4090 price from `price.serverless` in Runpod's GPU catalog. Confirm against Runpod's documentation and the first invoice that this is the rate billed for the endpoint's workers.

**Later:**

- **Legacy supervised jobs.** Jobs marked `execution.kind: "qsb-supervised-service-v1"` are rejected by exact submission and by the solved-result, pause, resume and status routes, and the UI hides their pause and resume controls. The deployment's database started empty, so it holds none; removing these guards is a separate change.
- **#122:** support more than one QSB generator version, with the first generator change.
- **#85 phase 3:** billing, terms of use, a web application firewall and rate limits. This needs a separate decision.
- **#119:** the QSB author's answers on the security figure, SHA-256 Config A, re-authorization and the single output.

## Known gaps

- No external audit of the service, the SDK or the PQB construction is on record.
- A resume can't use a new solver release: a withdrawal keeps the release it pinned at creation ([changing the pin](operator/GRINDER.md#changing-the-pin-or-the-image)).
- The GPU spend cap bounds what each submission reserves, not the whole invoice: crash loops and Runpod's own retries are outside it ([runbook](operator/OPERATIONAL-RUNBOOK.md#spend-cap)).
- The coordinator meters already-paid chunks as a standard pause drains them. Chunks paused with mainnet disabled or with their owner disallowed are metered only when polling resumes. Measured GPU usage is not reconciled with the Runpod invoice ([runbook](operator/OPERATIONAL-RUNBOOK.md#measured-gpu-usage)).
- Reservation immutability rests on the store's code (`ReservationImmutable`), not IAM: Firestore IAM is database-wide, so every identity with records access could rewrite any row ([terraform/README.md](../terraform/README.md#iam-and-accepted-trade-offs)).
