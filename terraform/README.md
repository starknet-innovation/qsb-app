# Terraform deployment (Google Cloud application, Runpod GPUs)

This folder deploys the **single Workflows application pipeline** to the Google Cloud project `qsb-app` in `europe-west2`: the API service → the `qsb-withdrawal` workflow → the coordinator service → Runpod, with the coordinator re-checking every hit on the CPU in-process ([how a withdrawal runs](../README.md#how-a-withdrawal-runs)). The web app and API are served at `https://qsbvault.app`. GPU searches run on a Runpod serverless endpoint that an operator creates by hand ([Runpod endpoint](#runpod-endpoint)); this stack declares no Runpod resource and no GPU infrastructure. The state bucket, image repository, custom roles, secrets and the GitHub deploy identity come from the [project-owner bootstrap](../ops/github-gcp/README.md), which also lists the order in which a new deployment is set up.

Applying Terraform doesn't turn mainnet on and doesn't authorize a spend: the deploy-time switches do the first ([runbook](../docs/operator/OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches)), and every withdrawal needs the user's approval.

## Resources

| Component | Resources |
| --- | --- |
| Web | GCS bucket `<project>-web` (versioned, uniform access; objects readable by name, the bucket not listable) behind a Cloud CDN backend bucket; a global external Application Load Balancer on IPv4 and IPv6, HTTPS only (port 443, a Google-managed certificate for `domain`, TLS 1.2+ `MODERN` policy) with security headers on every response; the domain's A and AAAA records in the Cloud DNS zone |
| API | Cloud Run service `qsb-api`, reached only through the load balancer (`INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER`) by a serverless network endpoint group; `/api/*` and `/v1/*` go to it, uncached, and everything else to the bucket |
| Persistence | Firestore Native database `(default)` in `europe-west2`, collection `records`: point-in-time recovery, delete protection, `prevent_destroy`, a TTL policy on `expireAt`, and composite indexes on (`pk`, `sk`), (`sk`, `pk`) and (`webhookQueue`, `webhookDueAt`) |
| Search control | Cloud Run service `qsb-coordinator` (internal ingress; only the workflow's service account may invoke it) and the Cloud Workflows workflow `qsb-withdrawal`; no generic retry around paid work (only a throttled coordinator call is retried; after any other failure a new tick runs, at most three times) |
| Runtime image | One image for all three services, `europe-west2-docker.pkg.dev/qsb-app/qsb/app@sha256:…`, by digest. `QSB_SERVICE` picks the entry point (`server/cloud-run.ts`) |
| Identities | One service account per service (`qsb-api`, `qsb-coordinator`, `qsb-webhooks`), the workflow's (`qsb-workflow`) and the schedule's (`qsb-scheduler`), with no keys; the operators' grants ([IAM](#iam-and-accepted-trade-offs)) |
| Operations | Cloud Monitoring alert policies on 5xx responses of each service, on failed withdrawal executions, on withdrawals paused for an operator and on stray payments (log-based metrics); service logs in Cloud Logging |
| Webhook retries (off by default) | With `webhook_dispatcher_enabled`, Cloud Run service `qsb-webhooks` and a Cloud Scheduler job that calls it every 5 minutes (`webhooks.tf`); see [Scheduled webhook dispatcher](../docs/operator/OPERATIONAL-RUNBOOK.md#scheduled-webhook-dispatcher) |
| External | The Runpod serverless endpoint; the secrets `qsb-runpod` (the coordinator's Runpod API key) and optional `qsb-slipstream` (the API's MARA Slipstream credential), created by the bootstrap and given their values by a project owner; the optional Cloud KMS fee key; the Cloud DNS zone and the domain registration. Terraform reads these and never holds a secret value |

Every service serves one request per instance. `max_instances` (default 2, at most 10) bounds the API's and the coordinator's instances, so at most that many requests run at once on each; the dispatcher runs on at most one. `max_instances = 0` freezes the stack: every service is scaled by hand to zero instances, so nothing reads or writes the records. No Cloud Armor policy, WAF or rate limit is set up.

The API names `https://<domain>` (`APP_ORIGIN`) in sign-in challenges and allows it for CORS, along with `https://starknet-innovation.github.io` (`CORS_EXTRA_ORIGINS` in `server/app.ts`), which is allowed for CORS but never named in a challenge. The `.app` top-level domain is HSTS-preloaded, so browsers reach it over HTTPS only.

## Prerequisites

- Terraform 1.11+ (less than 2), Node.js 22+, npm, Python 3, curl, Docker and the Google Cloud CLI.
- The [bootstrap](../ops/github-gcp/README.md) done, the DNS zone and domain in place and the app tfvars uploaded.
- For a stack that searches, the [Runpod endpoint](#runpod-endpoint), a version of `qsb-runpod`, the grinder image digest and its pqb commit. Leave all four Runpod settings empty for a frontend/API preview.

## Settings

The deploy reads them from `gs://qsb-app-tfstate/qsb/main/app.tfvars.json` and passes `source_commit` and `app_image` itself. [`terraform.tfvars.example`](terraform.tfvars.example) lists them.

| Variable | Value | Why |
| --- | --- | --- |
| `project`, `region` | `qsb-app`, `europe-west2` | `region` is an organisation requirement, and `check-single-pipeline.py --deploy` refuses any other. Changing either is a new stack, never an in-place change: `terraform_data.region_pin` refuses the replacement |
| `network` | `mainnet` | required, no default; network identity only |
| `domain`, `dns_zone` | `qsbvault.app`, `qsbvault-app` | the load balancer's certificate, the API's origin, and the zone that holds the domain |
| `operator_members` | `user:` or `group:` members | the people who reconcile by hand; at least one, never a service account, domain or public member |
| `runpod_endpoint_id`, `runpod_api_key_secret`, `grinder_image`, `grinder_commit` | all four, or all empty | the GPU backend; see [Runpod endpoint](#runpod-endpoint) |
| `mainnet_enabled`, `exact_submit_enabled` | `false` by default | changed only with the user's explicit approval; see the [switch matrix](../docs/operator/OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches) |
| `api_keys_enabled` | `false` | scoped API keys ([docs/operator/API.md](../docs/operator/API.md#api-keys)); turned on only with the maintainer's explicit approval of third-party access |
| `slipstream_secret` | empty, or `qsb-slipstream` | the API's optional MARA Slipstream credential; see [MARA Slipstream credential](#mara-slipstream-credential) |
| `service_fee_enabled`, `service_fee_signers` | `false`, empty | offers the optional USD 200 service fee; see [Service fee key](#service-fee-key) |
| `webhook_dispatcher_enabled` | `false` | see [Scheduled webhook dispatcher](../docs/operator/OPERATIONAL-RUNBOOK.md#scheduled-webhook-dispatcher) |
| `rate_limit_enabled` | false | a Cloud Armor policy in front of the API: 20 sign-in and 300 other requests a minute per client address, then 429. Before turning it on, a project owner grants `qsb-deploy` Compute security admin and adds `compute.securityPolicies.get` to `qsbPlanRead` ([bootstrap](../ops/github-gcp/README.md)) |
| `owner_allowlist`, `owner_max_active_jobs`, `owner_max_gpu_seconds` | off | the [per-owner limits](../docs/operator/OPERATIONAL-RUNBOOK.md#per-owner-limits) on the API and coordinator; they add no IAM grant and enable nothing |
| `max_instances` | `2` | instances per service; `0` freezes the stack |
| `alert_notification_channels` | empty | existing Cloud Monitoring notification channels; empty creates the alert policies without notifications |

## Build

`terraform/scripts/build.mjs --network=mainnet` runs the pinned upstream preparation, the typecheck and frontend build, bundles the three services into one server file, builds and tests the offline consensus adapter for linux/amd64 on the runtime image's own base, and writes the image's build context (`terraform/.build/image`: the bundle, the adapter and `server/Dockerfile`), the frontend and `manifest.json`: the commit, `clean`, the network, the served release and every file's SHA-256. It deploys nothing. `--network=mainnet` is required; an omitted or other network is refused. The builder refuses a dirty tree; `--allow-dirty` permits local inspection only and records `clean:false`, which the Terraform release gate rejects.

Artifacts must remain in `terraform/.build` through plan and apply. Terraform rejects a mismatched commit or network, a dirty build, changed artifact hashes, changed frontend file membership, a build that doesn't record the pinned grinder release, an incomplete Runpod configuration, and an `app_image` that isn't in this project's `qsb` repository in this region, by digest, with a tag starting with `source_commit` in a repository with immutable tags. These checks are local consistency controls, not cryptographic provenance of a developer-controlled manifest. Never apply a stale saved plan after changing the checkout, configuration or artifacts.

## Deploy from GitHub

`.github/workflows/deploy.yml` plans as `qsb-plan`, which can change nothing in the stack, and applies as `qsb-deploy`, which only a job approved on the `qsb-deploy` environment can use, both through Workload Identity Federation ([bootstrap](../ops/github-gcp/README.md)). It runs on every push to `main` except docs-only ones, and on demand from the Actions tab, while the repository variable `QSB_GCP_DEPLOY_ENABLED` is `true`:
1. **build**, with no cloud credentials: the build above, and the runtime image as an OCI archive, from exactly the context the manifest lists. The plan and apply jobs take its build as an archive, checked by digest, and unpack it with `github_deploy.py unpack`, which refuses anything but regular files and directories under `terraform/.build`: the build job runs npm and bundlers, so its archive can't replace a script or add a Terraform file to the checkout the credentialed jobs run.
2. **plan**, as `qsb-plan`: pushes the image by digest, tagged `<commit>-<run>-<attempt>`, and checks the pushed digest is the built one. Then it fetches the tfvars, plans with `source_commit` and `app_image` set to the pushed commit and image, writes a summary to the run page, runs `check-single-pipeline.py --deploy` and keeps the saved plan in the state bucket. It takes no state lock, since `qsb-plan` can't write the state, and it stops before planning if `qsb-plan` or `qsb-deploy` can be impersonated by more than its one subject.
3. **apply**, as `qsb-deploy`, only when the plan has changes: waits for a reviewer on the `qsb-deploy` environment. Read the summary on the plan job's page and what the commit changes, then approve or reject: the job runs that commit's code with the deploy's access, and the summary is that commit's output. The tfvars aren't in Git, so the summary's settings table is where a changed setting shows: for every tfvars variable but the pinned project and region and the build manifest's path, what the last apply that completed recorded (`terraform_data.deploy_settings`) and what this plan would apply. An apply that fails on any resource the configuration still declares leaves the earlier record, so the next plan still shows its settings as changing. The network, a switch, a limit, a secret's name or the grinder commit is printed on both sides. A setting whose value identifies something (the operators, the fee signers, the allowlist, the alert channels, the Runpod endpoint, the grinder image, the domain and DNS zone) is printed as how many values it has and whether they changed. Every setting that changes is named above the table: check each against the tfvars you meant to deploy, and reject a change you didn't make. Once approved it applies that exact plan, checked by digest, with the build the plan used. Terraform refuses the plan if the state has changed since. Re-running a failed apply job reuses its plan and asks for approval again.

Runs are one at a time. A newer push waits for the current run, and replaces any older run that's still waiting to start. Don't cancel a run while it's applying: GitHub may kill Terraform before it saves its state. If that happens, check for a leftover lock and an `errored.tfstate` kept with the run's logs, push the state as a project owner (`terraform force-unlock` first if a lock remains, then `terraform state push errored.tfstate`), then plan again; never re-apply blind. The workflow never runs a first apply, because `--deploy` refuses an empty state. It doesn't touch the Runpod endpoint or any secret value.

**The logs are public.** This repository is public, so its Actions logs, step summaries and artifacts are too.
- Terraform and `gcloud` output goes to private log files, kept with the saved plan under `qsb/github-deploy/<run>-<attempt>/` in the state bucket.
- The workload identity provider and the two service accounts are repository secrets, so GitHub masks them; the tfvars' identifying values and every Terraform output are masked as soon as they're read.
- The run page shows only redacted errors, and a summary of which resources and attributes change, without their values, and of the settings: the ones that identify nothing with their values, the rest as a count (`terraform/scripts/github_deploy.py`).
- The build artifact is public, because it holds only what the public source builds.

**What the approval is.** An IAM boundary: `qsb-deploy` accepts only the token GitHub issues to a job on the `qsb-deploy` environment, and GitHub starts that job only once the environment's rules pass. Every other job of `deploy.yml` or `gcp-auth.yml` on `main` gets `qsb-plan`, which can change nothing but its own records ([bootstrap](../ops/github-gcp/README.md)). What it rests on: the environment's settings (its reviewers, whether administrators may bypass them, whether a reviewer may approve their own run, its restriction to `main`), which repository administrators control; and the reviewer's reading of the commit, since the approved job runs that commit's code and the plan and summary are that commit's output. Branch protection on `main` limits what reaches a reviewer.

## First apply

The first apply in a project runs once, as a project owner, from a clean pushed commit on `main`, after steps 1 to 6 of the [setup order](../ops/github-gcp/README.md#set-up-a-new-deployment):

```sh
gcloud auth application-default login
npm ci && npm run vendor && npm test
node terraform/scripts/build.mjs --network=mainnet
commit="$(git rev-parse HEAD)"
repository=europe-west2-docker.pkg.dev/qsb-app/qsb/app
docker build --platform linux/amd64 -t "$repository:$commit-first" terraform/.build/image
gcloud auth configure-docker europe-west2-docker.pkg.dev
docker push "$repository:$commit-first"
digest="$(gcloud artifacts docker images describe "$repository:$commit-first" --format 'value(image_summary.digest)')"
work="$(mktemp -d)"
gcloud storage cp gs://qsb-app-tfstate/qsb/main/app.tfvars.json "$work/app.tfvars.json"
terraform -chdir=terraform init
terraform -chdir=terraform plan -var-file="$work/app.tfvars.json" -var "source_commit=$commit" \
  -var "app_image=$repository@$digest" -out="$work/first.tfplan"
terraform -chdir=terraform show -json "$work/first.tfplan" > "$work/first.json"
python3 terraform/tests/check-single-pipeline.py "$work/first.json" --deploy --first-apply
# Review the complete plan, then:
terraform -chdir=terraform apply "$work/first.tfplan"
rm -rf "$work"
```

`--first-apply` requires a create-only plan: an empty state, and nothing that already exists. Workflows may not yet have its service agent when the apply creates `qsb-withdrawal`, just after the plan enabled the API; the apply then stops with "Workflows service agent does not exist" and keeps what it created. Create the agent (`gcloud beta services identity create --service=workflows.googleapis.com --project qsb-app`), then plan again and check that plan with `--deploy` and without `--first-apply`, since the state is no longer empty, before applying it. The Google-managed certificate becomes active only once the domain's new A and AAAA records resolve to the load balancer, which can take from minutes to about an hour; until then HTTPS requests fail. Then check `https://qsbvault.app/` and an uncached `GET /api/config`. From then on, deploys run from GitHub; the plan files and tfvars hold identifying values, so keep them out of Git and delete them.

## Runpod endpoint

GPU searches run on one Runpod serverless endpoint. Terraform doesn't create it, and no Runpod provider is used: an operator creates the endpoint in the Runpod console, and this stack only tells the coordinator where it is. Set all four of `runpod_endpoint_id`, `runpod_api_key_secret`, `grinder_image` and `grinder_commit`, or leave all four empty; anything between is refused. With all four empty, the stack serves no solver release and refuses new withdrawals before any reservation.

To stand it up, in this order:

1. **Image.** Take the grinder image reference by digest and its pqb commit from the image build's job summary ([`worker/gpu/README.md`](../worker/gpu/README.md)): `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:<64 hex>` is `grinder_image`, and the commit, also in the image's `io.starknet-innovation.qsb.pqb-commit` label, is `grinder_commit`. A tag is refused, and so is a commit other than the one `src/pqb-core/provenance.json` pins. The image is a public GHCR package, so Runpod pulls it with no registry credential.
2. **Endpoint.** In the Runpod account, create a serverless endpoint that runs exactly that image reference (the coordinator compares the `image` Runpod's endpoint API reports for the endpoint itself), with no container registry credential set, and with:
   - GPU: RTX 4090 only (`NVIDIA GeForce RTX 4090`, pool `ADA_24`), with no other GPU type or pool;
   - workers: minimum 0 and production maximum 8 pending Runpod support's explanation of the measured concurrency ceiling. The account limit and app ceiling are both 30 ([runbook](../docs/operator/OPERATIONAL-RUNBOOK.md#gpu-capacity-and-spend));
   - scaling: queue delay (`QUEUE_DELAY`), not request count: under request-count scaling Runpod reports no idle timeout and the coordinator refuses the endpoint;
   - idle timeout: set explicitly, at most 5 s (`maxIdleSeconds`); start-up (init) timeout: set explicitly, at most 120 s (`maxInitSeconds`). Runpod reports an unset start-up timeout as null, which the coordinator refuses;
   - execution timeout: 420 s (`executionTimeoutMs`);
   - no container arguments, command, entrypoint, environment variables, network volume or mounts.

   Its ID is `runpod_endpoint_id`.
3. **Secret.** A project owner adds the Runpod API key as a version of `qsb-runpod` ([bootstrap, step 2](../ops/github-gcp/README.md#set-up-a-new-deployment)). Its value is the key as a plain string. Treat it as a credential: enter it only in your own terminal or the console, never in an issue, PR, chat, tfvars file or AI tool.
4. **Wire it.** Set the four variables in the tfvars (`runpod_api_key_secret = "qsb-runpod"`), upload them and deploy. The plan grants `roles/secretmanager.secretAccessor` on `qsb-runpod` to the coordinator's service account and to each of `operator_members`, sets the coordinator's `RUNPOD_ENDPOINT_ID`, `RUNPOD_API_KEY_SECRET` (`projects/qsb-app/secrets/qsb-runpod/versions/latest`), `QSB_GRINDER_IMAGE` and `QSB_GRINDER_COMMIT`, and sets `SOLVER_RELEASE_ID` on the API and the coordinator. It refuses a secret that isn't replicated in this region only, and any secret but `qsb-runpod`.

Only the coordinator gets the four Runpod settings and the secret grant; the API and the webhook dispatcher get neither. The coordinator isn't attached to a VPC, so it reaches Runpod over Cloud Run's own outbound internet access. The key never appears in Terraform, state, a request body or a log.

**Served release.** The stack serves one solver release derived from the upstream commit in `src/pqb-core/provenance.json` and the canonical digest of `contracts/pqb-grinder-v1.json`. Terraform derives the ID, requires the build manifest to record it and sets `SOLVER_RELEASE_ID` when the four Runpod settings are present. The release-ID prefix and the endpoint-ID and image patterns come from `server/grinder-identifiers.json`. [Release identity](../docs/operator/GRINDER.md#the-served-release)

**Limits.** The coordinator's environment (`GPU_WORKERS_MAX`, `GPU_WORKERS_MIN`, `GPU_EXECUTION_TIMEOUT_MS`, `GPU_MAX_IDLE_SECONDS`, `GPU_MAX_INIT_SECONDS`, `MAX_JOB_USD`, `MIN_USD_PER_GPU_HOUR`) and the `gpu_limits` output publish `workersMax`, `workersMin`, `executionTimeoutMs`, `maxIdleSeconds`, `maxInitSeconds`, `maxJobUsd` and `minUsdPerGpuHour` from `server/gpu-spend.json`, and the `gpu_limits` output also publishes `maxRaisedJobUsd`; Terraform doesn't duplicate those literals. The cap is USD 100 of reserved GPU time per withdrawal: each submission's worker start-up, execution timeout and idle wait. An audited operator raise can lift one paused withdrawal's cap to at most `maxRaisedJobUsd` (USD 300) ([runbook](../docs/operator/OPERATIONAL-RUNBOOK.md#raise-a-withdrawals-gpu-cap)). For each withdrawal the coordinator reads the RTX 4090 price from Runpod, records it on the job and derives that job's GPU-seconds cap from it, so there is no fixed GPU-seconds cap to configure here. A price below `minUsdPerGpuHour` (USD 0.50 an hour) is refused like an unreadable one: nothing is submitted and the withdrawal pauses. When a tick has work to send, the coordinator reads the endpoint from Runpod and doesn't submit unless its image, GPU type, worker limits, timeouts and container settings match the above. Crash loops and Runpod's own retries are outside the cap, so it doesn't bound the whole invoice. The spend rules are in the runbook's [GPU capacity and spend](../docs/operator/OPERATIONAL-RUNBOOK.md#gpu-capacity-and-spend). Applying Terraform doesn't call Runpod or start a workflow, and configuring the endpoint doesn't enable mainnet or exact submission.

**Who can read the key.** `qsb-runpod` can be read by:

- the coordinator's service account, when it calls Runpod;
- the operators, directly, for [reconciliation](../docs/operator/OPERATIONAL-RUNBOOK.md#reconcile-an-unknown-gpu-submission);
- project owners;
- `qsb-deploy`, and so any deploy job that runs on the `qsb-deploy` environment: it can change the secret's IAM, and deploy code that runs as the coordinator.

The key is whatever Runpod API key is stored, and it can do everything that key's Runpod permissions allow. Runpod also offers restricted API keys, scoped per endpoint to read-only or read/write; this stack doesn't use one. A separate read-only key for reconciliation, which only reads job status, endpoint health and the endpoint's settings, would keep an operator from submitting paid work; it isn't implemented. To back out, clear the four variables and deploy; the secret and the endpoint are left alone.

## MARA Slipstream credential

By default the API calls MARA Slipstream without credentials. To use MARA's privileged submission (a client code) or an API key, in this order:

1. **Secret.** A project owner adds a version to `qsb-slipstream` ([bootstrap, step 2](../ops/github-gcp/README.md#set-up-a-new-deployment)). Its value is a JSON object with one or both of these fields, and no others:
   - `client_code`: the client code MARA issued for privileged submission (1–256 visible ASCII characters). The API adds it to the body of transaction submissions only, as MARA specifies: `{"client_code": "…", "tx_hex": "…"}`.
   - `authorization`: an `Authorization` header value, if MARA issues one (printable ASCII). The API sends it on every Slipstream request.

   Treat both as credentials. Enter them only in your own terminal or the console: never in an issue, PR, chat, tfvars file or AI tool.
2. **Wire it.** Set `slipstream_secret = "qsb-slipstream"` in the tfvars, upload them and deploy while no deposit or withdrawal is in flight. The plan grants `roles/secretmanager.secretAccessor` on that secret to the API's service account and sets the API's `SLIPSTREAM_SECRET` (`projects/qsb-app/secrets/qsb-slipstream/versions/latest`), and nothing else. The variable refuses any other secret, and the plan a secret that isn't replicated in this region only.
3. **Check.** Straight after the apply, `GET /api/rates` through the app should still return MARA's rates; a new API instance reads the credential on its first rates call and then reuses it for a minute, and answers 503 `miner_rate_unavailable` if it can't read it. The apply starts new instances, so check against those: a rates answer from them shows the new secret was read. If it doesn't, back out (below). This shows the API can read and parse the secret. It can't show that MARA accepts the credential: rates is a public read, and the client code is only sent with a submission. The first deposit or withdrawal is the first live test.

**Who can read the key.** At runtime, only the API's service account. Project owners can read it, and so can `qsb-deploy`, which can change the secret's IAM and deploy code that runs as the API. Share the key on that basis.

**Behaviour once configured.** Only requests to `https://slipstream.mara.com` use the credential. The client code goes only in the body of deposit and withdrawal submissions (`POST /api/transactions`), never in reads or headers. An `authorization` value, if set, goes as a header on every request (rates, status, submissions). The app's manual-submission link stays the plain Slipstream page, since a client code in the page would reach every visitor; an operator can use MARA's own client URL by hand. The API reads the secret's latest version on each request, so a new version of a value the deployed code already supports needs no deploy.
- If the secret can't be read or is malformed, requests stop with "Miner API credential is unavailable" before anything is sent. Deposits and withdrawals read it before recording their intent and reuse that value for the POST, so such a failure leaves nothing recorded and the user can simply retry.
- If MARA answers 401 or 403, the request has already been sent, and it fails with "Miner API authorization is unavailable". Treat a deposit or withdrawal submission that fails this way as uncertain, not unsent: reconcile it, and never sign or submit a different transaction in its place.

To back out, set `slipstream_secret = ""` and deploy; the secret itself is left alone.

## Service fee key

The optional service fee ([docs/operator/API.md](../docs/operator/API.md#service-fee)) is paid to the P2WPKH address of a Cloud KMS key. To offer it:

1. **Key.** A project owner creates it once, with `ops/service-fee-key/key.py` ([README](../ops/service-fee-key/README.md)): `qsb/service-fee`, `EC_SIGN_SECP256K1_SHA256`, HSM, in this project and region, with the named signers and read access for `qsb-deploy`.
2. **Wire it.** Set `service_fee_enabled = true` and `service_fee_signers` to exactly the users `key.py` named, upload the tfvars and deploy. The plan reads the key, its version 1 and its public key, checks they're an enabled `EC_SIGN_SECP256K1_SHA256` HSM key in this project and region, reads the key's IAM policy and refuses it unless only `service_fee_signers` can sign, and adds the API's `QSB_SERVICE_FEE_PUBLIC_KEY` and, for each signer, `roles/serviceusage.serviceUsageConsumer` on the project (so the sweep, run with their own sign-in, can bill its Cloud KMS calls to this project), and nothing else. Terraform declares no Cloud KMS resource and grants no Cloud KMS role: `ops/service-fee-key` manages the key's IAM, and Terraform only checks it. No service account of the stack can sign.
3. **Check.** `GET /v1/config` reports a `serviceFeeAddress`, and it's the address that `npm run service-fee -- address` prints ([runbook](../docs/operator/OPERATIONAL-RUNBOOK.md#service-fee)).

To stop offering it, set `service_fee_enabled = false` and deploy. The key and what its address holds are left alone; moving the funds is in the [runbook](../docs/operator/OPERATIONAL-RUNBOOK.md#service-fee).

## IAM and accepted trade-offs

| Identity | Grants |
| --- | --- |
| `qsb-api` | `qsbApiRecords` (read, query, create, update and delete records); `roles/workflows.invoker` on the project, to start withdrawal executions; `qsb-slipstream` access when configured |
| `qsb-coordinator` | `qsbCoordinatorRecords` (read by key, create and update; no query, no delete); `qsb-runpod` access when a GPU provider is configured |
| `qsb-workflow` | `roles/run.invoker` on `qsb-coordinator` only; `roles/workflows.invoker` on the project, to start its own continuations; `roles/logging.logWriter` |
| `qsb-webhooks` (dispatcher) | `qsbWebhookRecords` (query, read by key, create and update; no delete) |
| `qsb-scheduler` | `roles/run.invoker` on `qsb-webhooks` only |
| `operator_members` | `qsbOperatorRecords` (read, query, create, update and delete records), `roles/workflows.invoker`, `roles/logging.viewer`, `roles/serviceusage.serviceUsageConsumer` (to bill their own sign-in's API calls to the project); `qsb-runpod` access when a GPU provider is configured |
| `service_fee_signers` | `roles/serviceusage.serviceUsageConsumer` on the project, only with `service_fee_enabled`; their signing grant is on the key ([ops/service-fee-key](../ops/service-fee-key/README.md)) |

The custom roles are defined in [`policies/roles.json`](policies/roles.json); the bootstrap creates them and every plan refuses one whose permissions differ from the file. No runtime service account has a key or any Cloud KMS permission; `qsb-deploy` and `qsb-plan` can only view the fee key and read its public key ([ops/service-fee-key](../ops/service-fee-key/README.md)). The API service accepts unauthenticated requests, since the load balancer carries no Google identity; its ingress setting admits them only through the load balancer.

These trade-offs are accepted:

- **Firestore IAM is database-wide.** A records role applies to every document in the database; IAM can't limit it to some rows. So the rule that outpoint and script reservations (`OUTPOINT#` and `SCRIPT#` rows) are only ever created, never updated or deleted, is enforced by the store code, which refuses any other write to them (`ReservationImmutable` in `server/store.ts`), not by IAM. The API and operator roles include delete, and the coordinator and dispatcher roles update: code running as one of them, or an operator acting outside the reconcile tools, could change or delete any row, reservations included.
- **Operator MFA is the organisation's.** Operators sign in with the Google organisation's 2-step verification; no IAM condition of the stack checks it.
- **Operators can read `qsb-runpod`**, so that the reconcile CLI can read job status and endpoint health. With that key an operator could also run GPU work outside the spend cap.
- **The deploy service account is broad.** `qsb-deploy` administers Cloud Run, storage, Firestore, service accounts, Workflows, the load balancer and DNS, and the IAM of the two secrets. Its project IAM grants are limited by condition to the roles `roles.json` lists, and only a job on the `qsb-deploy` environment, which waits for its reviewer, can use it; every other job of the deploy workflows gets the read-only `qsb-plan` ([bootstrap](../ops/github-gcp/README.md)).
- **The fee key's signers are managed outside Terraform.** `ops/service-fee-key` sets the key's IAM; Terraform only checks it.

## State

State lives in `gs://qsb-app-tfstate` under `qsb/main` (`backend "gcs"` in `versions.tf`, fixed so a run can't start a second state elsewhere), which GCS locks natively. The bucket is versioned, so earlier state versions stay recoverable. This stack never manages that bucket. Plans and any local `errored.tfstate` may contain operational metadata: keep them private and outside Git. `.gitignore` excludes state, plans, local tfvars and artifacts. No credentials belong in source. Commit `.terraform.lock.hcl`.

## Updates and rollback

Every update is a deploy from `main`: merge the reviewed change, and the deploy plans and, once approved, applies it.

**Upload order.** `index.html` is the only file that names the content-hashed `assets/*`. The apply uploads every asset first (`google_storage_bucket_object.assets`, with `create_before_destroy`) and every changed non-hashed built file (`google_storage_bucket_object.static`), then `index.html` on its own (`google_storage_bucket_object.index`, which depends on both). A changed non-hashed file or `index.html` keeps its name, so it is replaced delete-first: its old object is deleted, then the new one uploaded. An asset's name is its content, so it's never replaced in place, and one dropped from the build (the previous bundle's) is deleted only after the new `index.html` is uploaded. The bucket therefore never serves an `index.html` that names a missing or not-yet-uploaded asset. `check-single-pipeline.py` refuses source that loses this order, and every plan that creates and deletes one object name at different addresses or replaces a `create_before_destroy` object. Don't use `-target` on frontend objects, which loses the order. Three gaps remain:
- Between the delete and the upload of a replaced non-hashed file or `index.html`, a request for it gets a 404 (Cloud CDN doesn't cache it): `/` itself 404s for that moment when `index.html` changes.
- The non-hashed files (such as `qsb/*.py`) are replaced before `index.html`, so a page loaded mid-apply can mix versions.
- A tab opened before the deploy asks for the old solver-worker file when it starts the worker, and that file is gone.

**Caching.** Assets are cached for a year (`immutable`); every other file is revalidated on each request (`no-cache`), and Cloud CDN caches by those headers and never caches a missing object. So a deploy needs no cache invalidation. To clear the cache anyway: `gcloud compute url-maps invalidate-cdn-cache qsb-web --path '/*' --global --project qsb-app`. API requests are never cached and reach the API with their headers, cookies and query as the client sent them ([docs/operator/API.md](../docs/operator/API.md#credentials-and-cors)). No SPA error rewrite is configured, so API errors are never rewritten into a misleading HTML success.

**Rollback.** Revert `main` to an approved earlier commit through a reviewed PR, and review the plan the deploy makes. A rollback never releases consumed commitments or reservations, never duplicates paid work, and doesn't authorize a spend. Don't roll back reservation semantics or replay old workflows without a reviewed reconciliation decision ([runbook](../docs/operator/OPERATIONAL-RUNBOOK.md#rollback)). The records database and the web bucket have `prevent_destroy`, and the database delete protection, so `terraform destroy` can't discard durable data; removal is a separate explicit action.

## Validation without cloud changes

PR CI's `terraform-selected-solver` check compares the selected release and upstream commit in the configured Runpod mock plan with the app's build manifest and generated registry. It also checks that a contract change at the same upstream pin changes the release ID, that the API admits the served release and that it refuses retired releases before reserving inputs.

```sh
terraform -chdir=terraform fmt -check -recursive
terraform -chdir=terraform init -backend=false
terraform -chdir=terraform validate
# First build from the current clean committed checkout (mainnet identity for these tests).
export TF_VAR_source_commit="$(git rev-parse HEAD)"
node terraform/scripts/review-fixtures.mjs
terraform -chdir=terraform test -json -verbose > /tmp/qsb-terraform-tests.jsonl
python3 terraform/tests/check-single-pipeline.py /tmp/qsb-terraform-tests.jsonl
```

The tests plan against a mocked Google provider and never call Google Cloud. `check-single-pipeline.py` reads the source, then either the expanded mock plans (the unconfigured preview, a configured Runpod endpoint, the miner credential, the webhook dispatcher and the service fee) or a saved real plan. It checks:
- the reviewed resource and data-source types only, no module, no `templatefile`, no file input outside the build, the roles, the GPU limits, the handler budgets, the grinder identifiers and search contract, and the pinned grinder commit, no Cloud KMS resource and no secret version read;
- exactly the API and coordinator services (and the dispatcher when enabled), each on its ingress, one request per instance, at most ten instances, with its own service account; only the API without invoker IAM;
- the environments: the records settings on every service, the Runpod settings and GPU limits on the coordinator only, all four or none, the miner credential and the fee key on the API only, the records settings alone on the dispatcher;
- the only secret grants: the API's on `qsb-slipstream`, the coordinator's and the operators' on `qsb-runpod`, each `secretAccessor` and each matching its environment reference;
- project grants of reviewed roles only, each service its own records role, operators users or groups only, no public member; Cloud Run invokers the workflow's and the schedule's only; the schedule only with the dispatcher, with no retry and an empty JSON object as its body;
- the workflow: one coordinator call with OIDC, retried only when throttled; after any other failure at most three restarts, counted across continuations, each after a wait of at least the coordinator's request timeout plus its handler budget and with no new paid work on its first tick, then `WorkflowInterrupted`;
- database delete protection and the frontend upload order.

With `--deploy` it also requires `var.region` to be `europe-west2` and every planned location to be that region or global, `qsb-*` service and account names, no resource missing from the state, and a state that holds resources (or, with `--first-apply`, a create-only plan). These checks don't call Google Cloud or Runpod and don't certify a real deployment: live IAM and service behaviour and browser serving need real checks.

## Switches and limits

`mainnet_enabled` and `exact_submit_enabled` are the [deploy-time switches](../docs/operator/OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches). `owner_allowlist`, `owner_max_active_jobs` and `owner_max_gpu_seconds` (default: off) set the [per-owner limits](../docs/operator/OPERATIONAL-RUNBOOK.md#per-owner-limits) on the API and coordinator; they add no IAM grant and enable nothing.
