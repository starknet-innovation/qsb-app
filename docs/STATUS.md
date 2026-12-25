# Status

The code in this repository searches with upstream's PQB grinder on a Runpod serverless endpoint (RTX 4090 only) and serves PQB vaults only. It deploys to the Google Cloud project `qsb-app` in `europe-west2`, serving the web app and API at https://qsbvault.app ([terraform/README.md](../terraform/README.md)). The deployment starts with an empty database. PR CI builds the worker image without publishing it, and the image push and attestation remain unverified. The production image, endpoint and `qsb-runpod` secret are covered under [Open](#open).

## Deployment

- **Project and region.** One Terraform stack in `qsb-app`, `europe-west2`: the Cloud Run services `qsb-api`, `qsb-coordinator` and, when enabled, `qsb-webhooks`, all on one image by digest; the `qsb-withdrawal` workflow; Firestore records; Secret Manager; the static web app in Cloud Storage behind a global load balancer with Cloud CDN. Its state is at `gs://qsb-app-tfstate/qsb/main`.
- **Setup.** A project owner runs the bootstrap, adds the secret values, sets up DNS, uploads the tfvars, configures GitHub and runs the first apply ([ops/github-gcp](../ops/github-gcp/README.md#set-up-a-new-deployment)).
- **Deploys.** With the repository variable `QSB_GCP_DEPLOY_ENABLED` set to `true`, `.github/workflows/deploy.yml` plans each push to `main` and applies after an approval on the `qsb-deploy` environment ([terraform/README.md](../terraform/README.md#deploy-from-github)). The first apply is a project owner's, run locally after the bootstrap in [ops/github-gcp](../ops/github-gcp/README.md) ([terraform/README.md](../terraform/README.md)).
- **Switches.** An uncached `GET /api/config` reports the mainnet and submit switches. Approvals and switch changes are recorded in the private deployment record, not in Git ([runbook](operator/OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches)). API keys, the scheduled webhook dispatcher, the per-owner limits and the optional service fee are off by default.

## Decisions

- One pipeline: the Workflows coordinator. QSB runs on mainnet only.
- GPU work runs on one Runpod serverless endpoint, RTX 4090 only, with no other provider and no fallback. The search is upstream's grinder from `fireblocks-labs/pqb` at the commit `src/pqb-core/provenance.json` pins ([app / grinder boundary](operator/GRINDER.md)).
- PQB only: the deployment registers no Config A vault and takes no deposit into one ([API](API.md#vault-protocols)).
- At most USD 100 of reserved GPU worker time (cold start, execution timeout and idle wait of each submission) per withdrawal, at the RTX 4090 price read from Runpod once and frozen on the job ([runbook](operator/OPERATIONAL-RUNBOOK.md#spend-cap)).
- No test chains: testing happens on mainnet with small deposits. Before submit, an offline consensus check runs Bitcoin Core's script interpreter on the exact signed transaction (#20).
- One deposit per vault. The server reserves each vault's script on the deployment, by any address, and refuses a script another vault has reserved or one already paid on chain ([API](API.md#vault-registration)). It flags a payment to a vault's script beyond its deposit, and no withdrawal spends it ([API](API.md#stray-payments)).

`AGENTS.md` lists these with the funds-safety invariants.

## Done

- The first mainnet deposit and withdrawal (#22), on an earlier deployment of this app. The on-chain record is in [FIRST-MAINNET-WITHDRAWAL.md](FIRST-MAINNET-WITHDRAWAL.md).
- Phases 1 and 2 of the non-custodial API and SDK (#85): `/v1`, the OpenAPI spec, scoped API keys, per-owner limits, signed webhooks, and the TypeScript SDK and `qsb` CLI ([API](API.md)).
- Each deposit's QSB version, deposit outpoint, status and flagged stray payments, in the vault list and an export (#27).

## Open

**Before turning on mainnet operations:**

1. **Image.** After legal clearance, manually dispatch the publication workflow from `main` with `legal_clearance_confirmed=true` and verify the resulting image attestation ([app / grinder boundary](operator/GRINDER.md#worker-image)).
2. **Runpod.** Create the endpoint with a maximum of eight workers pending Runpod support's explanation of the measured concurrency ceiling, and add the API key as a version of `qsb-runpod` ([Runpod endpoint](../terraform/README.md#runpod-endpoint)). Set a spend limit or alert in the Runpod account.
3. **Legal (worker image):** the worker image redistributes upstream's prebuilt grinder binary (MIT, Fireblocks), built with NVIDIA's CUDA toolkit, on NVIDIA's CUDA base image. The image carries upstream's `LICENSE` and `THIRD_PARTY_NOTICES.md` in `/opt/qsb/licenses/pqb/`; it adds nothing for the Python dependencies or the CUDA base image beyond what they ship with. Whether publishing it on GHCR, as the public package Runpod pulls, is permitted, and what else must accompany it, needs legal review ([third-party notices](../THIRD_PARTY_NOTICES.md)).

**After the first deploy:**

- **Caller records.** The API's access line records the caller's address as the second-to-last `X-Forwarded-For` entry, the address the load balancer received the request from ([runbook](operator/OPERATIONAL-RUNBOOK.md#who-called-the-api)). Until a check after the deploy passes, treat the logged address as unverified. The check sends a request through the load balancer to a path only it uses (for example `/v1/caller-check-<random>`, which answers 404 and is still logged), with its own made-up `X-Forwarded-For: 192.0.2.1`, and finds its line by that path. The logged `caller.address` must be the checker's real address, not `192.0.2.1`, and `requestId` must be the trace ID of Cloud Run's request entry for the same request. If either shows the value sent, or is missing, remove that field from `server/cloud-run.ts`.
- **First measured withdrawal.** The largest round chunks took 199–219 seconds on RTX 4090s with synthetic inputs, within the 360-second grind limit. A complete withdrawal through the Runpod path remains unverified. Check the first withdrawal's `usage` against those measurements ([runbook](operator/OPERATIONAL-RUNBOOK.md#measured-gpu-usage)).
- **Runpod's automatic retries.** Check whether Runpod retries a failed serverless job on its own (the endpoint health reports a `retried` count). The coordinator reserves one execution timeout per submission; a retry would run the same request again, outside that reservation.
- **Price source.** The coordinator reads the RTX 4090 price from `price.serverless` in Runpod's GPU catalog. Confirm against Runpod's documentation and the first invoice that this is the rate billed for the endpoint's workers.

**Later:**

- **Legacy supervised jobs.** Jobs marked `execution.kind: "qsb-supervised-service-v1"` are rejected by exact submission and by the solved-result, pause, resume and status routes, and the UI hides their pause and resume controls. The deployment's database starts empty, so it holds none; removing these guards is a separate change.
- **#122:** support more than one QSB generator version, with the first generator change.
- **#85 phase 3:** billing, terms of use, a web application firewall and rate limits. This needs a separate decision.
- **Service fee:** the optional USD 200 fee (paid in BTC, opt-in, not enforced) is built but not offered. Turning it on needs the Cloud KMS key created ([ops/service-fee-key](../ops/service-fee-key/README.md)) and a legal and tax review of charging it.
- **#119:** the QSB author's answers on the security figure, SHA-256 Config A, re-authorization and the single output.

## Known gaps

- A resume can't use a new solver release: a withdrawal keeps the release it pinned at creation ([changing the pin](operator/GRINDER.md#changing-the-pin-or-the-image)).
- The USD 100 cap bounds what each submission reserves, not the whole invoice: crash loops and Runpod's own retries are outside it ([runbook](operator/OPERATIONAL-RUNBOOK.md#spend-cap)).
- The coordinator meters already-paid chunks as a standard pause drains them. Chunks paused with mainnet disabled or with their owner disallowed are metered only when polling resumes. Measured GPU usage is not reconciled with the Runpod invoice ([runbook](operator/OPERATIONAL-RUNBOOK.md#measured-gpu-usage)).
- Reservation immutability rests on the store's code (`ReservationImmutable`), not IAM: Firestore IAM is database-wide, so every identity with records access could rewrite any row ([terraform/README.md](../terraform/README.md#iam-and-accepted-trade-offs)).
