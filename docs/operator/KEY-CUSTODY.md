# Key custody: operator credentials and legacy vaults

What the operator and the deployment hold, and how existing Config A vaults differ. The client's side, from vault creation to withdrawal, is in [KEY-CUSTODY.md](../KEY-CUSTODY.md). The [diagram](../key-custody.png) covers both pages; its source is [`key-custody.html`](../key-custody.html).

**The service holds no key that can spend a vault.** The original wallet is a service-enforced requirement, not a condition in the vault script: someone with complete recovery material could use a helper they control, or for PQB no helper at all, to construct a spend outside the service.

## What runs where

- **QSB service on Google Cloud** (project `qsb-app`, `europe-west2`): the API and coordinator Cloud Run services, the Firestore records database, and the `qsb-withdrawal` workflow that calls the coordinator, with its CPU verifier. It holds vault and job records, session and API key hashes and webhook secrets. The API's service account reads the MARA credential; the coordinator's reads the Runpod API key.
- **Service fee key (optional)**: a Cloud KMS `EC_SIGN_SECP256K1_SHA256` key at HSM protection level, `qsb/service-fee`, that a project owner creates (`ops/service-fee-key`). Its private half never leaves the HSM and can't be exported. The API's environment holds the public key, which Terraform reads from Cloud KMS at plan time. No runtime service account has a Cloud KMS permission, and the deploy's service accounts `qsb-deploy` and `qsb-plan` can only view the key and read its public key. Only the users named as signers get `roles/cloudkms.signer` on it (a project owner can change that IAM, as with any key); the sweep tool uses it to move what the fee address received. `ops/service-fee-key` manages that IAM; Terraform only checks it.
- **Runpod**: the serverless endpoint runs the grinder worker image (the deployment's, by digest). For each chunk it receives the coordinator's API key, the stage's public problem and packet (the vault script, its curve-point menus and table, and the unsigned withdrawal transaction template), the manifest hash, the assigned range and a random request token. PQB menus are curve points, never signature scalars. It returns untrusted hits.
- **MARA**: receives signed transactions and the optional authorization and client-code credentials.

## Credentials in a withdrawal

**Search.** Before each paid GPU submission the coordinator reads the Runpod API key from Secret Manager (`qsb-runpod`) and checks the endpoint's image and limits. The PQB reference on the coordinator CPU re-derives every returned hit through the canonical transaction and FindAndDelete path before selecting a full solution. A refusal holds the entire unit, and the coordinator stores the unit's bounded public candidate lines and verification context on the private job record for operator review.

**Submission.** The API reads the optional MARA credential from Secret Manager (`qsb-slipstream`) for deposits and withdrawals. It stores the signed withdrawal, including the disclosed HORS preimages, in one submission intent, then POSTs to MARA exactly once. An unknown outcome goes to an operator and is never resent ([exact submission](EXACT-SUBMIT.md)).

## Operator credentials

| Item | Created by | Held by | What the service stores |
| --- | --- | --- | --- |
| MARA Slipstream credential (optional) | A project owner, as the `qsb-slipstream` secret's version | Google Secret Manager, replicated in `europe-west2` only | Read at runtime by the API's service account only. Also readable by project owners, and by anyone who can deploy code to the API or change the secret's IAM: the deploy service account can do both, and only a deploy job from `main` on the `qsb-deploy` environment can use it: one its reviewer approved, or one a repository administrator let past that rule. Sent only to MARA |
| Runpod API key | Runpod account owner; stored by a project owner as the `qsb-runpod` secret's version | Google Secret Manager, replicated in `europe-west2` only; in memory on an operator's machine while the reconcile CLI runs | Read at runtime by the coordinator's service account only. Also readable by the operators (`operator_members`), directly, for `scripts/reconcile-submission.ts`, which uses it to read a job's status and the endpoint's health and never writes it anywhere; by project owners; and by anyone who can deploy code to the coordinator or change the secret's IAM: the deploy service account can do both, and only a deploy job from `main` on the `qsb-deploy` environment can use it: one its reviewer approved, or one a repository administrator let past that rule. Sent only to Runpod's API, as the Authorization header. Never in a job row, a log, Terraform state, the worker image or the endpoint's settings. It can do whatever its Runpod permissions allow: a full-access key, or anyone with the Runpod console login, can run GPU work outside the service's spend cap. Runpod offers restricted keys, scoped per endpoint to read-only or read/write; the deployment doesn't use one, and a separate read-only key for reconciliation isn't implemented |
| Runpod worker job key | Runpod, for each worker | The worker's environment (`RUNPOD_AI_API_KEY`), set by Runpod | Used by the Runpod SDK in the worker only to fetch its jobs, report it is alive and return outputs to Runpod; the handler never reads it. The service never holds it. The endpoint has no container registry credential: Runpod pulls the public grinder image from GHCR |
| Service fee key (optional) | A project owner, in Cloud KMS (`ops/service-fee-key`) | Cloud KMS HSM; not exportable | The public key only, in the API's environment. Only the named signers (users, signing in with the organisation's 2-step verification) can sign, to move the fee address's funds |

## Who can do what

- **Operator**: the people or groups in `operator_members`, signing in with the organisation's 2-step verification (no IAM condition of the stack checks it). They reconcile records after an unknown outcome, re-pin a withdrawal whose grinder image produced nothing to the deployment's image, raise the GPU cap of a withdrawal paused at it, and write missing script reservations. Their records access is database-wide: Firestore IAM can't limit it to some rows, so their tools, not IAM, keep them to the rows a decision needs and keep reservations unchanged. They can't sign, and their tools never resubmit.
- **Service fee signers** (optional): the users `ops/service-fee-key` named, each with `roles/cloudkms.signer` on the key, signing in with the organisation's 2-step verification. They can sign spends of the fee address only, never of a vault. The sweep tool prints the signed transaction and broadcasts nothing.
- **Whoever can deploy**: project owners, and a deploy from `main` that the `qsb-deploy` environment's reviewer approved or a repository administrator let past, through the deploy service account. They control the web app code that runs in the browser and can read the MARA credential and the Runpod API key through the services that read them.

## Existing Config A vaults

The service registers no new Config A vault and searches none; these facts apply to existing vaults and backups.

- A vault holds HORS one-time secrets, 2 rounds of 150. They stay in browser or worker memory and encrypted backups, or in the external manager's storage. The service holds commitments only.
- The browser opens an existing backup with the pinned Config A Python through Pyodide, in a local Web Worker.
- The SDK and CLI get commitments, and only the preimages a signed withdrawal discloses.
- A spend would disclose 15 of the 300 preimages, in the signed transaction.

## Sources

Sources: `src/lib/pqb.ts`, `src/pqb-core/provenance.json`, `server/pqb-reference.ts`, `src/lib/backup.ts`, `public/qsb/bridge.py`, `public/qsb/qsb_pipeline.py`, `src/lib/wallet.ts`, `src/mainnet/localSignature.ts`, `server/app.ts`, `server/chain.ts`, `server/scoped-keys.ts`, `server/webhooks.ts`, `terraform/variables.tf`, `terraform/compute.tf`, `terraform/data.tf`, `terraform/policies/roles.json`, `ops/github-gcp/bootstrap.py`, `server/secrets.ts`, `src/TransactionDialog.tsx`, `server/providers.ts`, `server/submit-exact.ts`, `src/App.tsx`, `server/transaction-checks.ts`, `sdk/public-runtime.ts`, `sdk/custody.ts`, `sdk/verify-pqb-witness.ts`, `sdk/agent.ts`, `sdk/signer.ts`, `sdk/client.ts`, `sdk/cli.ts`, `src/lib/service-fee.ts`, `server/service-fee.ts`, `server/service-fee-sweep.ts`, `ops/service-fee-key/key.py`, `server/runpod.ts`, `server/compute-provider.ts`, `server/search-protocol.ts`, `worker/gpu/handler.py` and [EXACT-SUBMIT.md](EXACT-SUBMIT.md). Keep this page, [KEY-CUSTODY.md](../KEY-CUSTODY.md), `docs/key-custody.html` and `docs/key-custody.png` in step; see "Docs" in `AGENTS.md`.
