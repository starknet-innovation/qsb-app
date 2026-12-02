# Moving QSB to a new account in eu-west-2

The organisation requires all QSB infrastructure and data in eu-west-2 (London), in a new AWS account that people
reach through IAM Identity Center. For the app stack (`terraform/`), `check-single-pipeline.py` refuses any resource
that sets its own region, and `--deploy` refuses a plan whose `var.region` isn't eu-west-2 or with any resource,
or any nested region such as a DynamoDB replica's, outside it. GPU work runs on a Runpod serverless endpoint,
outside AWS ([Runpod endpoint](../terraform/README.md#runpod-endpoint)).

The steps below build a new account for the code in this repository. The deployed eu-west-2 stack runs the code
[status](STATUS.md#deployed) names, which also has a GPU stack on AWS Batch; removing it is
[an open item](STATUS.md#removing-the-aws-gpu-stack).

**Status (2 October 2026):** steps 1–11 are done, and the new stack is live. The GitHub part of step 12 is done.
Left: the local-profile part of step 12, and, after the new stack has run a full deposit and withdrawal,
deleting the old stack's retained data (cleanup; never the new stack's). The old stack gets no more deploys.

**QSB started over in the new account.** The new stack was built from scratch, and no data was copied: the records
table, sessions and owner data all started empty. Users see a new app URL and sign in again; vaults created on the
old stack don't appear on the new one.

A region or account move is always a new stack, never a change of `region` or account on an existing one:
- The Terraform stack pins its state to a region (`terraform_data.region_pin`).
- `check-single-pipeline.py --deploy` refuses a plan that doesn't find the resources in its state, or that finds
  them in another region.
- Terraform refuses any account other than `aws_account_id`.

Follow these steps for any new account.

**Who:** the steps are marked by who runs them.

| Mark | Who |
| --- | --- |
| **AWS admin** | the organisation's AWS administrator. Runs the new account's bootstraps, sets up Identity Center, and grants the temp admin role. |
| **temp admin** | a temporary administrator role for the first app apply and the ID registration, given to the QSB owner for that day and removed afterwards |
| **operator** | `qsb-operator`. In the new account it's assumed through the Identity Center permission set; in the old account, through the existing operator user. |
| **key holder** | whoever holds MARA's client code, or the Runpod API key |

Claude never runs admin steps, never handles the client code or the Runpod key, and never reads table contents.

**Why admin stays someone else.** The boundaries and alerts only hold while the operator can't edit them, and that
holds only while the administrator is a different person.
- A stolen admin session could mint IAM keys, read the MARA credential or swap the frontend.
- A stolen `qsb-operator` session lasts at most an hour and can't touch IAM.

## Build the new stack

Nothing live changes in this phase.

1. **Check the old stack has nothing to carry over** (operator, with the owner). The new stack won't know about
   anything on the old one.
   - No vault on the old stack holds funds. If one does, withdraw it there first.
   - No deposit is held or unconfirmed, and no withdrawal intent is unconfirmed.
   - No GPU work is in flight, and the withdrawal state machine has no running executions
     (`aws stepfunctions list-executions --state-machine-arn <arn> --status-filter RUNNING` lists none).
   - Repeat these checks just before the switch-on (step 10).
2. **Identity Center and account basics** (AWS admin, new account).
   - Create a permission set for the QSB operator (for example `QsbOperator`). Assign it to the QSB owner in the new
     account. It gets its inline policy in step 4. Keep its session duration at one hour; `qsb-operator` sessions
     are an hour at most anyway.
   - Keep the access portal's session short too (for example one hour). It limits how long a stolen CLI sign-in
     token stays usable.
   - **MFA.** The two access roles no longer check MFA themselves, because Identity Center enforces it for the
     whole instance, not per permission set. Confirm that Identity Center prompts for MFA at every sign-in
     ("always-on") and requires users to register an MFA device.
   - Create the GitHub OIDC provider (`token.actions.githubusercontent.com`), which the deploy role trusts. This must
     exist before `bootstrap.py` runs in step 4.
   - **New-account limits.**
     - Lambda reserved concurrency: the app reserves `lambda_concurrency` (2 by default) for each of the API and
       coordinator, and 1 for the webhook dispatcher when it's on; a new account's quota may be lower.
     - CloudFront: new accounts sometimes need AWS to verify them before they can create a distribution.
     - Alert routing: the AWS admin sets up where the app's alarms go (the SNS topic for `alarm_actions`) and runs a
       delivery test.
3. **Private inventory** (AWS admin). Write it for the new account with:
   - `account` (the new one), `region` `eu-west-2`, `subject` (the same GitHub main-branch subject) and a new
     `state_bucket` name;
   - `operator_sso_permission_set` (for example `QsbOperator`) instead of `operator_user`;
   - `api_functions`: `["<name>-api"]`, from the stack's planned `name` (for example `["qsb-app-api"]`). The
     runtime boundary lets only that function read `qsb/slipstream`, and the render stops without it;
   - empty `distributions`, `origin_access_controls` and `response_headers_policies`. None exist yet. The
     deploy policy names an `UNREGISTERED` placeholder until the real IDs are registered in step 7, so the policies
     keep the same shape.
4. **Bootstrap** (AWS admin). Run `ops/github-aws/bootstrap.py`, then `ops/github-aws/bootstrap_access.py`: plan
   first, then `--apply`.
   - They create the deploy role, the runtime boundary, the state bucket in eu-west-2, `qsb-viewonly` and
     `qsb-operator`.
   - The two access roles trust only the permission set's role. There's no IAM user.
   - Render `permission-set.json` with `python3 ops/github-aws/access.py INVENTORY OUTPUT_DIR` and attach it to the
     permission set as its inline policy. It allows assuming those two roles and nothing else.
   - Then check with `verify_access.py --profile qsb-view --inventory INVENTORY --live`. It simulates the
     installed roles, and the role Identity Center provisions in this account for the permission set, so it tests
     the permission set's installed policy, not the rendered file. It fails until the permission set is assigned to
     the account.
   - **Profiles.** While the old stack is still up, give the new account's operator profile its own name, for
     example `qsb-new-operator` (use the profile example in `ops/github-aws/README.md`, with that name), so it
     can't be mistaken for the old account's `qsb-operator`. Step 12 renames it.
5. **Grinder image.** Take the image reference by digest from the image build, and check its attestation
   ([app / grinder boundary](GRINDER.md#worker-image)). The image is on GHCR and needs no copy into the account.
6. **App stack, first apply** (temp admin).
   - Follow "First apply in an account" in `terraform/README.md` with the new `aws_account_id`,
     `region = "eu-west-2"`, the four Runpod settings empty, `operator_principal_arns` set to the new `qsb-operator`
     role, and both mainnet switches **off**.
   - Leave `slipstream_secret_arn` empty for now.
   - `check-single-pipeline.py --deploy --first-apply` must pass.
7. **Register the edge IDs** (temp admin).
   - Add the new CloudFront distribution, both origin access controls (the frontend's and the API's) and the
     response-headers ID to the inventory.
   - Run `update_installed.py` as a plan, then with `--apply`. From then on `qsb-operator` manages the whole stack. It
     refuses if `api_functions` doesn't name the API function this apply created, with its own role: fix the
     inventory, then install the corrected boundary, or the API can't read `qsb/slipstream`.
     The `UNREGISTERED` placeholder keeps the operator policy count the same, so this shouldn't happen. If it
     refuses anyway because the count changed, stop. The AWS admin then creates the extra `qsb-operator-<n>`
     managed policy under `/qsb/bootstrap/` with the document `access.py INVENTORY DIR` renders, attaches it to
     `qsb-operator`, and re-runs the update. `bootstrap_access.py --resume` can't do this: it refuses policies that
     differ from the render.
   - Then the AWS admin removes the temp admin role.
8. **Credentials** (AWS admin, with the key holders).
   - Create `qsb/slipstream` in the new account in eu-west-2 with `{"client_code": "…"}`, as in `terraform/README.md`
     ("MARA Slipstream credential").
   - Then the operator sets its ARN as `slipstream_secret_arn`, plans and applies.
   - `GET /api/rates` through the new URL must return 200.
   - Then set up the Runpod endpoint and its `qsb/runpod` secret, and wire them in, as in "Runpod endpoint" in
     `terraform/README.md`.
9. **Check** (operator).
   - `/api/config` shows mainnet, the served grinder release and the switches off.
   - Signing in is fine. Create nothing else: with the switches off, creating a vault still works.

## Switch-over

10. **Switch on** (operator, with the owner's OK).
    - Repeat step 1's checks on the old stack.
    - Set both switches on in the new stack, plan and apply.
11. **Retire the old stack's services** (the QSB owner, old account; done on 30 September 2026). Step 1 of "Decommission the
    old stack" below destroys everything that could take a deposit, and keeps the data. Afterwards nothing is left to
    switch back on by mistake. Deleting the kept data still waits for the cleanup.
12. **Point the tooling at the new account.** Rename the `qsb-new-operator` profile to `qsb-operator` once the old
    account's profile is no longer needed.
    - Set the GitHub repository secrets `QSB_AWS_ACCOUNT_ID`, `QSB_AWS_ROLE_ARN` (the new `qsb-github-deploy`) and
      `QSB_TERRAFORM_STATE_BUCKET`, and the variable `QSB_AWS_REGION` (eu-west-2). To deploy from GitHub, finish
      the setup in "Deploy from GitHub" in `terraform/README.md`.
    - Point the local `qsb-view` and `qsb-operator` profiles at the new account's roles through Identity Center,
      with region eu-west-2.

What stays with the AWS admin once `qsb-operator` manages the stack is in
[ops/github-aws/README.md](../ops/github-aws/README.md#what-stays-with-the-aws-administrator).

## Rollback

There is none: since the switch-on (step 10), users are sent to the new stack, so fix forward. Until step 11 the
old stack still serves its routes and could still take a deposit, which is why step 11 re-checks it and removes its
app stack first.

## Decommission the old stack

Step 1 removes an app stack's services and keeps its data. Step 2 deletes the kept data, after the new stack has
run a full deposit and withdrawal. The old eu-west-1 stack has no app or GPU services left; its kept data remains
until step 2.

Immediately before step 1, repeat the checks of "Build the new stack" step 1 on the old stack: no vault holds
funds, no deposit is held or unconfirmed, no withdrawal intent is unconfirmed, no GPU work is in flight and the
withdrawal state machine has no running executions. If any fails, stop and resolve it on the old stack first.

1. **App stack** (operator, old account). Nothing can take a deposit or start GPU work after this.
   - Run `terraform state rm aws_dynamodb_table.records`, plus the frontend bucket and its configuration resources
     (every address from `terraform state list | grep -E '^aws_s3_bucket[a-z_]*\.frontend$'`).
   - Then run `terraform destroy`. It removes CloudFront, the API, the Lambdas, the state machine and the roles; the
     old URL stops working.
2. **Cleanup** (old account's administrator). Delete these permanently, checking each against this list first:
   - the old records table (disable deletion protection first);
   - note that deleting a table with point-in-time recovery makes DynamoDB keep a system backup of it for 35 days.
     Treat it as retained until it expires, so the old account holds QSB data until then. After 35 days, confirm it has expired: `aws dynamodb list-backups --region eu-west-1 --backup-type SYSTEM`
     should list nothing for the old table;
   - the old GPU stack's `qsb-solver` ECR repository. It still holds solver images, and a repository with images
     can't be deleted. Delete its images, confirm `aws ecr list-images --region eu-west-1 --repository-name qsb-solver` lists
     none, and delete the repository;
   - the old GPU stack's job bucket. Empty it first: it still holds the withdrawals' job inputs and outputs until they expire after
     30 days, and a bucket with objects can't be deleted. Confirm `aws s3 ls s3://<name> --recursive` lists nothing,
     then delete it;
   - the frontend bucket. It's versioned, so empty it first: delete every object
     version and delete marker (for example with the S3 console's "Empty bucket"), confirm
     `aws s3api list-object-versions --bucket <name>` lists nothing, then delete the bucket;
   - the old `qsb/slipstream` secret;
   - the old state bucket. It's versioned too, so empty every version and delete marker the same way before
     deleting it;
   - the old IAM identities, following the organisation's process.
