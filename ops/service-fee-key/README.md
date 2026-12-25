# Service fee key

The optional USD 200 service fee ([docs/operator/API.md](../../docs/operator/API.md#service-fee)) is paid to the P2WPKH address of a Cloud KMS key. A project owner creates that key once with `key.py`. The app stack only reads its public key and checks who may sign with it ([terraform/README.md](../../terraform/README.md#service-fee-key)).

The key:

- is `qsb/service-fee` (key ring `qsb`, key `service-fee`) in the stack's project and region, purpose `ASYMMETRIC_SIGN`, algorithm `EC_SIGN_SECP256K1_SHA256`, protection level `HSM`. The API derives the fee address from version 1's public key;
- keeps its private half in the HSM. It can't be exported, so **the fee address's funds exist only as long as the key version does**: don't disable or destroy it while the address holds anything. A destroyed version stays recoverable for 120 days (`--destroy-scheduled-duration`, the longest Cloud KMS allows);
- lets only the users named at creation sign: each gets `roles/cloudkms.signer` and `roles/cloudkms.publicKeyViewer` on this key alone. Signers are users only (`user:<email>`), never service accounts or groups, so every signature comes from a person signed in with the organisation's 2-step verification. No IAM condition of the key checks it; the organisation's sign-in policy does;
- gives the deploy's service accounts `qsb-deploy` and `qsb-plan` read access only (`roles/cloudkms.viewer` and `roles/cloudkms.publicKeyViewer`), so Terraform can read the public key and the key's IAM policy at plan time. No service account can sign.

`key.py` manages the key's IAM. Terraform never changes it: with `service_fee_enabled` its plan reads the key's IAM policy and refuses one where anyone but `service_fee_signers` holds a signing role, any signing grant is conditional, or anyone holds `roles/cloudkms.admin`, `roles/owner` or `roles/editor` on the key itself (`terraform/data.tf`). Project-level roles, such as a project owner's, aren't on the key's policy and aren't checked: project owners can always change the key's IAM.

## Create it

As a project owner, with `gcloud` signed in. Name each user who may move the fee funds with `--signer`:

```sh
python3 ops/service-fee-key/key.py --project qsb-app --region europe-west2 \
  --signer user:<signer's email> [--signer user:<another>]
```

That prints the `gcloud` commands and changes nothing. Review them, then run it again with `--apply`. It creates the key ring `qsb` if it's missing, then the key and its IAM bindings, and prints the key version's resource name and the signers. It refuses if `service-fee` already exists in the key ring: inspect that key before changing anything. Cloud KMS requires the `cloudkms.googleapis.com` API, which `gcloud` offers to enable on first use.

Then set `service_fee_signers` in the app tfvars to exactly the same members, and `service_fee_enabled = true` ([terraform/README.md](../../terraform/README.md#service-fee-key)). To change the signers later, change the key's IAM with `gcloud kms keys add-iam-policy-binding` / `remove-iam-policy-binding` and `service_fee_signers` together: a plan refuses a key whose signers differ from the variable, or that holds any role besides signer, public key viewer and viewer.

## Use it

Signers move what the fee address received with the operator sweep ([runbook](../../docs/operator/OPERATIONAL-RUNBOOK.md#service-fee)). It signs one digest per input with `asymmetricSign` and broadcasts nothing.

## Checks

`python3 ops/service-fee-key/test_key.py` checks the commands offline: the key's algorithm and protection level, the signer and deploy grants, and that signers can only be users.
