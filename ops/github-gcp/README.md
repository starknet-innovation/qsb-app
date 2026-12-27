# Google Cloud bootstrap

`bootstrap.py` creates what the GitHub deploy needs before Terraform can run in the Google Cloud project `qsb-app` (region `europe-west2`). A project owner runs it once. Everything else in the stack is Terraform's ([terraform/README.md](../../terraform/README.md)).

## What it creates

- **APIs** the bootstrap and a first plan need before Terraform enables the rest: Artifact Registry, Cloud KMS, Cloud Resource Manager, Cloud DNS, IAM, IAM Credentials, Secret Manager, Service Usage, Cloud Storage and Security Token Service.
- **State bucket** `gs://qsb-app-tfstate`, in `europe-west2`, with uniform bucket-level access, public access prevention and object versioning. Terraform keeps its state under `qsb/main` (`terraform/versions.tf`); the deploy keeps the app tfvars at `qsb/main/app.tfvars.json` and each run's saved plan and raw logs under `qsb/github-deploy/`.
- **Image repository** `qsb`, a Docker repository in Artifact Registry in `europe-west2` with immutable tags. The deploy pushes the runtime image there, tagged with the commit it was built from; Terraform refuses a repository whose tags aren't immutable.
- **Custom roles**: the four Firestore records roles in [`terraform/policies/roles.json`](../../terraform/policies/roles.json) (`qsbApiRecords`, `qsbCoordinatorRecords`, `qsbWebhookRecords`, `qsbOperatorRecords`), which Terraform grants and checks against that file; `qsbDeploySecrets`, which lets the deploy read a secret's metadata and change its IAM policy, never read a version; and `qsbPlanRead`, the plan's read-only role.
- **Secrets** `qsb-runpod` and `qsb-slipstream`, each replicated in `europe-west2` only, with no version. It never adds a secret value.
- **Deploy service account** `qsb-deploy`, with no key. Its roles:
  - unconditional: Cloud Scheduler admin, Compute load balancer admin, Compute security admin (the API's Cloud Armor policy), Datastore owner, DNS admin, IAM role viewer, service account admin, service account user, Logging config writer, Monitoring alert policy editor, Cloud Run admin, Service Usage admin, Storage admin, Workflows admin, and `qsbDeploySecrets`;
  - project IAM admin, under the condition that every grant it adds or removes is one of the roles `roles.json` lists: the four records roles and `roles/logging.logWriter`, `roles/logging.viewer`, `roles/serviceusage.serviceUsageConsumer` and `roles/workflows.invoker`;
  - Artifact Registry writer on the `qsb` repository.
- **Plan service account** `qsb-plan`, with no key. It reads the stack and changes nothing but its own records:
  - `qsbPlanRead` on the project: the configuration and IAM policy of the resources Terraform manages or checks. No write permission, and no Firestore record, secret version, Cloud Logging entry, stored object or Cloud KMS permission;
  - Artifact Registry writer on the `qsb` repository, to push the image the plan names;
  - Storage object viewer on the state bucket: the state, the tfvars, and every run's saved plan and raw logs;
  - Storage object creator on the state bucket, under the condition that the object is under `qsb/github-deploy/`: each run's saved plan and raw logs. It can't write the state or the tfvars, or replace an object.
- **Workload Identity Federation**: the pool `github` and its OIDC provider `qsb-app` for GitHub Actions. The provider accepts a token only from `starknet-innovation/qsb-app`, by name and numeric repository ID (so a repository later created under the same name is refused), on `refs/heads/main`, from `deploy.yml` or `gcp-auth.yml`. Each service account accepts one subject (`roles/iam.workloadIdentityUser`), built from the repository's own subject prefix (`--subject-prefix`, GitHub's `sub_claim_prefix`: `repo:<owner>@<owner ID>/<name>@<repository ID>` for this repository, whose subjects carry GitHub's immutable IDs):
  - `qsb-deploy` accepts `<prefix>:environment:qsb-deploy`, the subject GitHub gives only a job that names the `qsb-deploy` environment, which it starts only once that environment's protection rules pass;
  - `qsb-plan` accepts `<prefix>:ref:refs/heads/main`, the subject of every other job on `main`.

  Nothing accepts the repository or the pool as a whole, and every deploy's plan job refuses to go on unless `qsb-plan`'s policy admits only the branch's subject and `qsb-deploy`'s only the environment's, for the same repository. That check reads the two accounts' own policies: it doesn't see a project-wide grant of `roles/iam.workloadIdentityUser` or `roles/iam.serviceAccountTokenCreator`, which the bootstrap never makes, and it's part of the commit it runs on, so it catches a wrong binding, not a commit that drops the check. Each job prints the subject of its own token, so a binding that doesn't match shows what to bind. Customising the repository's or organisation's subject claim changes the subject, and then neither account accepts a job until a project owner rebinds it.

**What the deploy can do.** `qsb-deploy` is broad: it manages Cloud Run, storage, Firestore, service accounts, Workflows, the load balancer and DNS records, and the IAM of the two secrets. So it can deploy code that runs as any of the stack's service accounts, and grant anyone, itself included, access to a secret version. What limits it is where its project IAM grants go: only the roles `roles.json` lists. It can't make anyone a project owner or editor, or grant any role `roles.json` doesn't list, but it can grant any listed role to anyone, itself included.

**Who can use it.** Only a job GitHub started on the `qsb-deploy` environment, in `deploy.yml` or `gcp-auth.yml` on `main`: one its required reviewer approved, or one a repository administrator let through, since GitHub lets administrators bypass an environment's rules unless that is switched off, and lets a reviewer approve their own run unless self-review is prevented. That job runs the commit's own code and the plan the commit's plan job saved, and the summary the reviewer reads is that commit's output too. So an approval trusts the commit: read what it changes before approving, not only the summary. A commit on `main` that nobody approves gets `qsb-plan` only: it can read the stack's configuration, the state, the tfvars and earlier runs' plans and raw logs, push an image nothing deploys, and add records (so it could take a later run's record name and make that run fail), and it can't change the stack or reach `qsb-deploy`. The environment's reviewers, its administrator-bypass and self-review settings and its restriction to `main`, and branch protection on `main`, are part of this boundary ([Deploy from GitHub](../../terraform/README.md#deploy-from-github)).

## Run it

As a project owner, with `gcloud` signed in, from a clean checkout of a commit that is pushed. The script refuses a dirty tree. It needs GitHub's numeric ID of the repository and the prefix of its OIDC subjects:

```sh
python3 ops/github-gcp/bootstrap.py --repository-id "$(gh api repos/starknet-innovation/qsb-app --jq .id)" \
  --subject-prefix "$(gh api repos/starknet-innovation/qsb-app/actions/oidc/customization/sub --jq .sub_claim_prefix)"
```

That prints the commit, the `gcloud` commands in order and the IAM condition, and changes nothing. Review them, then run it again with `--apply`. It refuses if either service account, the workload identity pool or the state bucket already exists: inspect what's there before changing anything. It reads the project number only at apply time and never prints it. A resource it has just created, such as a service account, can take a minute or two to become visible to IAM, so a command that fails because something doesn't exist yet is retried for up to three minutes; any other failure stops at once. If it stops part-way, it names the step: fix the cause and run the plan's commands from that step on by hand, since a re-run refuses once a service account or the bucket exists.

## Set up a new deployment

In this order. Every step is a project owner's; nothing in the repository runs them.

1. **Bootstrap.** Run `bootstrap.py` as above: plan, then `--apply`.
2. **Secret values.** Add a version to each secret the deployment uses, in your own terminal, never in an issue, PR, chat, tfvars file or AI tool:

   ```sh
   read -rs value && printf '%s' "$value" | gcloud secrets versions add qsb-runpod --project qsb-app --data-file=- ; unset value
   ```

   `qsb-runpod` holds the Runpod API key as a plain string ([Runpod endpoint](../../terraform/README.md#runpod-endpoint)). `qsb-slipstream`, only if the deployment uses MARA's credential, holds a JSON object with `client_code`, `authorization` or both ([MARA Slipstream credential](../../terraform/README.md#mara-slipstream-credential)). Terraform reads only the secrets' metadata; the services read the `latest` version. Add a version before setting the matching tfvars entry, since a service with an empty secret refuses every request that needs it.
3. **Fee key (optional).** Only to offer the service fee: create the Cloud KMS key with [`ops/service-fee-key`](../service-fee-key/README.md).
4. **DNS zone and domain.** Create the Cloud DNS managed zone `qsbvault-app` for `qsbvault.app.` in the project, and register `qsbvault.app` through Cloud Domains with that zone as its DNS (Cloud Domains in the console, or `gcloud domains registrations register` with `--cloud-dns-zone=qsbvault-app`). Registration takes contact details and payment, so a person does it. Terraform reads the zone and owns only the domain's A and AAAA records, which point at the load balancer. The bootstrap enables Cloud DNS; `gcloud` offers to enable Cloud Domains on first use.
5. **Tfvars.** Write the app tfvars as JSON, from [`terraform/terraform.tfvars.example`](../../terraform/terraform.tfvars.example), and upload them:

   ```sh
   gcloud storage cp app.tfvars.json gs://qsb-app-tfstate/qsb/main/app.tfvars.json --project qsb-app
   ```

   Leave out `source_commit` and `app_image`: the deploy passes both. Keep the file out of Git. To change a setting later, such as a mainnet switch or the Runpod settings, upload a new file and run the deploy; its summary names every setting that differs from the last apply ([Deploy from GitHub](../../terraform/README.md#deploy-from-github)).
6. **GitHub.** Set the three repository secrets from the bootstrap's output, piped so no value is printed:

   ```sh
   gcloud iam workload-identity-pools providers describe qsb-app --workload-identity-pool github --location global \
     --project qsb-app --format 'value(name)' | gh secret set QSB_GCP_WORKLOAD_IDENTITY_PROVIDER
   gcloud iam service-accounts list --project qsb-app --filter 'email ~ ^qsb-plan@' --format 'value(email)' \
     | gh secret set QSB_GCP_PLAN_SERVICE_ACCOUNT
   gcloud iam service-accounts list --project qsb-app --filter 'email ~ ^qsb-deploy@' --format 'value(email)' \
     | gh secret set QSB_GCP_SERVICE_ACCOUNT
   ```

   They're secrets, not variables, because GitHub prints each step's inputs and environment in the log and masks only secrets. Create the `qsb-deploy` environment (Settings → Environments) with at least one required reviewer, and limit it to `main`; the deploy refuses to run unless the environment requires a reviewer. Switch off "Allow administrators to bypass configured protection rules", and switch on "Prevent self-review" where someone else can review. Then run **Verify QSB Google Cloud identity** (`gh workflow run gcp-auth.yml --ref main`). It ends with "Authenticated as qsb-plan." `qsb-deploy` is checked by the deploy's own apply job, the only kind of job that can use it.
7. **First apply.** The deploy workflow never applies to an empty state ([First apply](../../terraform/README.md#first-apply)), so a project owner runs the first one locally.
8. **Turn the deploy on.** Set the repository variable: `gh variable set QSB_GCP_DEPLOY_ENABLED --body true`. While it's anything else, `deploy.yml` does nothing. From then on every push to `main` plans, and applies once a reviewer approves.

## What stays with project owners

- the bootstrap itself, and any change to `qsb-deploy`'s or `qsb-plan`'s roles, the subjects they accept, the workload identity provider or the state bucket;
- secret values, and the fee key and its signers;
- the DNS zone and the domain registration;
- the app tfvars;
- the first apply;
- updating a custom role when `roles.json` changes: the bootstrap only creates roles, and a plan refuses a role whose permissions differ from the file. Update it with `gcloud iam roles update <role> --project qsb-app --permissions <the file's list, comma-separated>`, then deploy.

## Turning on API rate limits in an existing project

The bootstrap's Cloud Armor grants apply to new projects. Before setting `rate_limit_enabled = true` where the bootstrap already ran, a project owner runs:

```sh
gcloud projects add-iam-policy-binding qsb-app --member serviceAccount:qsb-deploy@qsb-app.iam.gserviceaccount.com --role roles/compute.securityAdmin --condition None
gcloud iam roles update qsbPlanRead --project qsb-app --add-permissions compute.securityPolicies.get
```

## Checks

`python3 ops/github-gcp/test_bootstrap.py` checks the commands offline: a private, versioned, regional state bucket; immutable image tags; the custom roles as `roles.json` defines them; empty regional secrets; the deploy's roles and its project IAM condition; that the plan identity only reads, pushes images and writes its own records; that only this repository's `main` workflows federate, each account from one subject under this repository's prefix and `qsb-deploy` only from a job on the `qsb-deploy` environment; that the workflows use the identities it binds; that no service account key is created; and the order of creation before grants.
