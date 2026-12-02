# Status

As of 2 December 2026. The code in this repository searches with upstream's PQB grinder on a Runpod serverless endpoint (RTX 4090 only) and serves PQB vaults only. **None of it is deployed.** PR CI builds the worker image without publishing it, and push-by-digest and attestation remain unverified. The eu-west-2 stack runs the code described under [Deployed](#deployed). The production image, endpoint and `qsb/runpod` secret are covered under [Open](#open).

## Deployed

- **Account and region.** One app stack and one GPU stack in a dedicated AWS account in eu-west-2, reached through IAM Identity Center. They hold no data from the eu-west-1 stack ([REGION-MIGRATION.md](REGION-MIGRATION.md)).
- **App source.** The deployed API and coordinator match the clean build of `cadb84ca94ae8f415dff93f6f32748c58ee636ea` ([deployment run](https://github.com/starknet-innovation/qsb-app/actions/runs/43234282600)); their ZIP hashes were independently read back after apply.
- **GPU search.** AWS Batch A10G GPUs in the GPU stack (`terraform/gpu` at that commit; state key `qsb/gpu/terraform.tfstate`). The served solver release is `combined-aws-sm86-v0.3.0` (`qsb-ranked-v2-40b5d9f9f741-6b4ac63b897c`), with `combined-aws-sm86-v0.2.0` enrolled for rollback. Their images are built in `starknet-innovation/qsb-solver` and held by digest in the account's `qsb-solver` ECR repository.
- **API.** CloudFront calls the API's Lambda function URL (`AWS_IAM` auth) through origin access control; there is no API Gateway (`terraform/web.tf`). The URL answers only requests signed by CloudFront, or by principals in this account with Lambda invoke permission: `qsb-operator`, the deploy role and the administrator.
- **Switches.** An uncached `GET /api/config` reports the mainnet and submit switches. Approvals and switch changes are recorded in the private deployment record, not in Git ([runbook](OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches)). API keys, the scheduled webhook dispatcher, the per-owner limits and the optional service fee are off by default.
- **Deploys.** `QSB_AWS_DEPLOY_ENABLED` is `true`: `.github/workflows/deploy.yml` plans each push to `main` and applies after an approval. A `qsb-operator` can also apply a reviewed plan ([terraform/README.md](../terraform/README.md#deploy-from-github)). Don't approve an apply of this code before the deploy prerequisites under [Open](#open) are done.

## Decisions

- One pipeline: the Step Functions coordinator. QSB runs on mainnet only.
- GPU work runs on one Runpod serverless endpoint, RTX 4090 only, with no other provider and no fallback. The search is upstream's grinder from `fireblocks-labs/pqb` at the commit `src/pqb-core/provenance.json` pins ([app / grinder boundary](GRINDER.md)).
- PQB only: the deployment registers no Config A vault and takes no deposit into one ([API](API.md#vault-protocols)).
- At most USD 100 of reserved GPU worker time (cold start, execution timeout and idle wait of each submission) per withdrawal, at the RTX 4090 price read from Runpod once and frozen on the job ([runbook](OPERATIONAL-RUNBOOK.md#spend-cap)).
- No test chains: testing happens on mainnet with small deposits. Before submit, an offline consensus check runs Bitcoin Core's script interpreter on the exact signed transaction (#20).
- One deposit per vault. The server reserves each vault's script on the deployment, by any address, and refuses a script another vault has reserved or one already paid on chain ([API](API.md#vault-registration)). It flags a payment to a vault's script beyond its deposit, and no withdrawal spends it ([API](API.md#stray-payments)).

`AGENTS.md` lists these with the funds-safety invariants.

## Done

- The first mainnet deposit and withdrawal, on the earlier eu-west-1 stack (#22). The on-chain record is in [FIRST-MAINNET-WITHDRAWAL.md](FIRST-MAINNET-WITHDRAWAL.md).
- Phases 1 and 2 of the non-custodial API and SDK (#85): `/v1`, the OpenAPI spec, scoped API keys, per-owner limits, signed webhooks, and the TypeScript SDK and `qsb` CLI ([API](API.md)).
- Each deposit's QSB version, deposit outpoint, status and flagged stray payments, in the vault list and an export (#27).
- The move to the new eu-west-2 account (REGION-MIGRATION.md steps 1–11, and the GitHub part of step 12).

## Open

**Before deploying this code**, in this order:

1. **Config A vaults.** After the deploy, no Config A withdrawal is searched, and a Config A deposit is refused. Inventory the deployed stack's Config A vaults that hold a deposit, and withdrawals in flight, and settle them on the current code first, or decide what happens to them.
2. **Unfinished withdrawals.** A withdrawal pinned to a qsb-solver release pauses as not served, and one with GPU work recorded on AWS Batch pauses for operator reconciliation and can't be resumed. Both keep their funding and helper outpoints reserved, and the app has no path to release them. Finish or drain them on the current code first; any left need a decision.
3. **AWS GPU stack.** Close mainnet operations and repeat the inventory under that fence before dismantling the GPU stack. Follow [Removing the AWS GPU stack](#removing-the-aws-gpu-stack) with the operator policies installed today. The reduced policies lack the AWS Batch, ECR and EC2 permissions the teardown needs.
4. **Image.** After legal clearance, manually dispatch the publication workflow from `main` with `legal_clearance_confirmed=true` and verify the resulting image attestation ([app / grinder boundary](GRINDER.md#worker-image)).
5. **Runpod.** Create the endpoint with a maximum of eight workers pending Runpod support's explanation of the measured concurrency ceiling. Have the administrator create the `qsb/runpod` secret and arrange security review of the coordinator and `qsb-operator` read permissions before installing the updated policies ([Runpod endpoint](../terraform/README.md#runpod-endpoint)). Set a spend limit or alert in the Runpod account.
6. **Legal (worker image):** the worker image redistributes upstream's prebuilt grinder binary (MIT, Fireblocks), built with NVIDIA's CUDA toolkit, on NVIDIA's CUDA base image. The image carries upstream's `LICENSE` and `THIRD_PARTY_NOTICES.md` in `/opt/qsb/licenses/pqb/`; it adds nothing for the Python dependencies or the CUDA base image beyond what they ship with. Whether publishing it on GHCR, as the public package Runpod pulls, is permitted, and what else must accompany it, needs legal review ([third-party notices](../THIRD_PARTY_NOTICES.md)).

**Until the deploy**, while the deployed stack still serves qsb-solver images:

- **Legal (qsb-solver images):** confirm that the redistribution approval covers the served image `combined-aws-sm86-v0.3.0`, and `combined-aws-sm86-v0.2.0`, which stays enrolled for rollback. The earlier approval covered `aws-v0.1.0`. This needs legal review.
- **Solver image pull by digest.** #22 asked that the first bounded run confirm AWS Batch pulled the enrolled solver image by digest. No run has confirmed it yet: the first withdrawal's record ([FIRST-MAINNET-WITHDRAWAL.md](FIRST-MAINNET-WITHDRAWAL.md)) doesn't include it. Check the image that withdrawal's Batch jobs ran in eu-west-1 while AWS still keeps their records, or on a withdrawal on the deployed eu-west-2 stack.

**After the deploy:**

- **First measured withdrawal.** The largest round chunks took 199–219 seconds on RTX 4090s with synthetic inputs, within the 360-second grind limit. A complete withdrawal through the Runpod path remains unverified. Check the first withdrawal's `usage` against those measurements ([runbook](OPERATIONAL-RUNBOOK.md#measured-gpu-usage)).
- **Runpod's automatic retries.** Check whether Runpod retries a failed serverless job on its own (the endpoint health reports a `retried` count). The coordinator reserves one execution timeout per submission; a retry would run the same request again, outside that reservation.
- **Price source.** The coordinator reads the RTX 4090 price from `price.serverless` in Runpod's GPU catalog. Confirm against Runpod's documentation and the first invoice that this is the rate billed for the endpoint's workers.
- **Caller records.** The API's access line records each caller's address, country and network as CloudFront saw them ([runbook](OPERATIONAL-RUNBOOK.md#who-called-the-api)). Until a check after it's deployed passes, treat the logged CloudFront fields as unverified. The check sends a request through CloudFront to a path only it uses (for example `/v1/caller-check-<random>`, which answers 404 and is still logged), with its own made-up values: `CloudFront-Viewer-Address: 192.0.2.1:1`, `CloudFront-Viewer-Country: ZZ`, `CloudFront-Viewer-ASN: 1`, and an `X-Amz-Cf-Id` of 54 letters and `==`. It finds its line by that path. Each logged field must show CloudFront's value: the caller's real address, country and network, and the `X-Amz-Cf-Id` header of the response. Remove from `server/lambda.ts` any field that shows the value sent, or is missing, because CloudFront doesn't replace that header.
- **Legacy supervised jobs.** Persisted jobs marked `execution.kind: "qsb-supervised-service-v1"` stay rejected by exact submission and by the solved-result, pause, resume and status routes, and the UI hides their pause and resume controls. These guards stay until the production inventory is complete and any matching rows are reconciled or quarantined; removing the old UI doesn't show the table holds none.
- **#122:** support more than one QSB generator version, with the first generator change.
- **#85 phase 3:** billing, terms of use, WAF and rate limits. This needs a separate decision.
- **Service fee:** the optional USD 200 fee (paid in BTC, opt-in, not enforced) is built but not offered. Turning it on needs the KMS key created ([ops/service-fee-key](../ops/service-fee-key/README.md)), the installed deploy policy updated, and a legal and tax review of charging it.
- **#119:** the QSB author's answers on the security figure, SHA-256 Config A, re-authorization and the single output.
- **The old eu-west-1 stack's** services were retired on 30 September 2026 (REGION-MIGRATION.md step 11), and its data was kept. Deleting that data is the remaining cleanup.
- **Local operator profiles:** the local-profile part of REGION-MIGRATION.md step 12 (pointing `qsb-view` and `qsb-operator` at the new account) is still to do.

## Known gaps

- A resume can't use a new solver release: a withdrawal keeps the release it pinned at creation ([changing the pin](GRINDER.md#changing-the-pin-or-the-image)).
- The USD 100 cap bounds what each submission reserves, not the whole invoice: crash loops and Runpod's own retries are outside it ([runbook](OPERATIONAL-RUNBOOK.md#spend-cap)).
- The coordinator meters already-paid chunks as a standard pause drains them. Chunks paused with mainnet disabled or with their owner disallowed are metered only when polling resumes. Measured GPU usage is not reconciled with the Runpod invoice ([runbook](OPERATIONAL-RUNBOOK.md#measured-gpu-usage)).

## Removing the AWS GPU stack

Open item 3. An operator runs the teardown as `qsb-operator` with the policies that still grant access to the GPU stack. The solver images are in `starknet-innovation/qsb-solver` on GHCR by digest, and the GPU bucket holds job inputs and outputs.

### Fence writes before the final inventory

1. **Drain on the deployed code.** Finish the Config A and unfinished-withdrawal checks above while the deployed AWS Batch stack still works. Agree a maintenance window with the owners and suspend other deploys and manual workflow starts, redrives, reconciliation and Batch submissions throughout the window.
2. **Close mainnet operations.** Obtain the user's explicit approval and apply the existing `mainnet_enabled=false` setting from the exact clean, pushed commit that is deployed. Use the private app tfvars and a reviewed plan for this switch change. The setting reaches both the API and coordinator and blocks funding, withdrawal creation and resume, and new paid work. A disabled coordinator pauses active withdrawals and preserves their reservations and provider state. Paid Batch jobs can still be in flight. [Deploy-time switches](OPERATIONAL-RUNBOOK.md#deploy-time-mainnet-and-submit-switches)
3. **Verify the fence and let old invocations finish.** Read back `transactions_enabled=false`, `exact_submit_enabled=false` and an uncached `GET /api/config` with `network: "mainnet"` and `operationsEnabled: false`. Use Lambda configuration readback for both functions. Each must report `LastUpdateStatus=Successful` and `QSB_MAINNET_ENABLED=false`. Query those fields and the configured timeout only. Then wait at least the longer of those two timeouts (120 seconds on the deployed commit) for invocations using the old settings to finish. [AWS Lambda update behavior](https://docs.aws.amazon.com/lambda/latest/dg/functions-states.html)
4. **Repeat the inventory while fenced.** Inspect the app's DynamoDB records across all owners using strongly consistent reads against the base table. Check Config A funding records against the chain and all nonfinal withdrawals, including paused jobs and unknown submissions. Confirm that there are no running Step Functions executions on the deployed `workflow_arn`, and list the `qsb-gpu` queue for each nonterminal Batch status (`SUBMITTED`, `PENDING`, `RUNNABLE`, `STARTING`, `RUNNING`). Allow for list propagation and recheck before touching state or deleting artifacts. Keep the existing stack and its evidence if the final inventory finds work requiring settlement or reconciliation. If the owner explicitly approves reopening operations to finish it, repeat the fence and final inventory afterward.

Keep the fence in force through teardown and the replacement app apply. Any later re-enable needs separate explicit user approval.

### Tear down the GPU stack

1. **Source.** Check out the last commit of `main` that has `terraform/gpu`, in a clean working copy:

   ```sh
   removal="$(git rev-list -n 1 origin/main -- terraform/gpu/main.tf)"
   git checkout --detach "$removal^"
   test -f terraform/gpu/main.tf && test -z "$(git status --porcelain)"
   ```

2. **Release manifest.** Build the app at that commit with the served release, which writes `terraform/.build/manifest.json` and changes nothing in AWS:

   ```sh
   node terraform/scripts/build.mjs --network=mainnet --solver-release=qsb-ranked-v2-40b5d9f9f741-6b4ac63b897c
   ```

3. **Init** the GPU stack's backend:

   ```sh
   terraform -chdir=terraform/gpu init -backend-config="bucket=${QSB_STATE_BUCKET:?Set the operator state bucket}" \
     -backend-config=key=qsb/gpu/terraform.tfstate -backend-config=region=eu-west-2 \
     -backend-config=encrypt=true -backend-config=use_lockfile=true
   ```

   Use the GPU stack's tfvars from the private deployment record, with `source_commit` set to the commit checked out in step 1 and `release_manifest_path` to `../.build/manifest.json`.
4. **Region pin.** `terraform_data.region_pin` has `prevent_destroy` and no AWS object: remove it from state.

   ```sh
   terraform -chdir=terraform/gpu state rm terraform_data.region_pin
   ```

5. **Empty the repository and the bucket.** A repository with images and a bucket with objects can't be deleted. Read their names from `terraform -chdir=terraform/gpu output -raw bucket` and the `qsb-solver` repository, then:

   ```sh
   aws ecr list-images --region eu-west-2 --repository-name qsb-solver --query 'imageIds[*]' --output json > /tmp/qsb-solver-images.json
   aws ecr batch-delete-image --region eu-west-2 --repository-name qsb-solver --image-ids file:///tmp/qsb-solver-images.json
   aws ecr list-images --region eu-west-2 --repository-name qsb-solver    # lists none
   aws s3 rm "s3://$(terraform -chdir=terraform/gpu output -raw bucket)" --recursive
   aws s3 ls "s3://$(terraform -chdir=terraform/gpu output -raw bucket)" --recursive    # lists nothing
   ```

   Skip `batch-delete-image` when the list is empty. If a delete is denied, the administrator runs it.
6. **Destroy.** Plan the destroy, check that it destroys only `qsb-gpu` resources (the compute environment, queue, job definition, launch template, roles, security group, watchdog, log groups, ECR repository and job bucket) and creates or changes nothing, then apply that plan:

   ```sh
   terraform -chdir=terraform/gpu plan -destroy -var-file=<gpu tfvars> -out=gpu-destroy.plan
   terraform -chdir=terraform/gpu apply gpu-destroy.plan
   ```

7. **Administrator.** Delete the `qsb-gpu-boundary` policy (`arn:aws:iam::<account>:policy/qsb/bootstrap/qsb-gpu-boundary`), which no role uses once the stack is gone, and any log group left under `/aws/batch/qsb-gpu`. Then keep the GPU stack's state object as the record of the destroy.
8. **Then** install the reduced operator and boundary policies (`ops/github-aws/update_installed.py`).

When this code is deployed, remove the stale keys from the deployed `app.tfvars.json` (`s3://<state bucket>/qsb/main/app.tfvars.json`): `solver_release_id` and every `batch_job_*` key. The repository variable `QSB_SOLVER_RELEASE_ID` is unused by this code; delete it (`gh variable delete QSB_SOLVER_RELEASE_ID`).
