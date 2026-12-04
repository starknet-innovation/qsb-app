#!/usr/bin/env python3
"""Create the optional service fee's Cloud KMS key: key ring qsb, key service-fee, ASYMMETRIC_SIGN with
EC_SIGN_SECP256K1_SHA256 at HSM protection level.

Run it as a project administrator with gcloud. Plans by default; --apply creates the key ring (if absent), the key
and its IAM bindings. Never changes an existing key: it stops if service-fee already exists. The key material never
leaves the HSM and can't be exported, so the fee address's funds exist only as long as the key version does.

Only the named signers (user: members, who sign in with 2-step verification) get roles/cloudkms.signer. The deploy's
two service accounts get read access only (roles/cloudkms.viewer and roles/cloudkms.publicKeyViewer): Terraform reads
the public key and checks the key's policy, and never signs.
"""
import argparse
import json
import re
import subprocess

KEY_RING = 'qsb'
KEY = 'service-fee'
ALGORITHM = 'ec-sign-secp256k1-sha256'
# The longest Cloud KMS allows: a destroyed version stays recoverable this long, as the fee address's funds depend
# on it.
DESTROY_SCHEDULED = '120d'
SIGNER_ROLES = ['roles/cloudkms.signer', 'roles/cloudkms.publicKeyViewer']
DEPLOY_ROLES = ['roles/cloudkms.viewer', 'roles/cloudkms.publicKeyViewer']


def signer_members(signers):
    """IAM members allowed to sign sweeps: users only, so a signer signs in with the organization's 2-step
    verification, never a service account key. terraform/variables.tf takes the same set as service_fee_signers."""
    pattern = r'user:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,63}'
    if not signers or any(not re.fullmatch(pattern, s) for s in signers):
        raise SystemExit('Name at least one signer, each as user:<email>.')
    return sorted(set(signers))


def check_project(project, region):
    if not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]', project):
        raise SystemExit('The project is a Google Cloud project ID.')
    if not re.fullmatch(r'[a-z]+-[a-z]+[0-9]', region):
        raise SystemExit('The region is a Google Cloud region, such as europe-west2.')


def version_name(project, region):
    return f'projects/{project}/locations/{region}/keyRings/{KEY_RING}/cryptoKeys/{KEY}/cryptoKeyVersions/1'


def commands(project, region, signers, create_key_ring=True):
    """The gcloud commands that create the key and its bindings, in order."""
    check_project(project, region)
    members = signer_members(signers)
    where = ['--project', project, '--location', region]
    out = []
    if create_key_ring:
        out.append(['gcloud', 'kms', 'keyrings', 'create', KEY_RING, *where])
    out.append(['gcloud', 'kms', 'keys', 'create', KEY, '--keyring', KEY_RING, *where,
                '--purpose', 'asymmetric-signing', '--default-algorithm', ALGORITHM, '--protection-level', 'hsm',
                '--destroy-scheduled-duration', DESTROY_SCHEDULED, '--labels', 'application=qsb'])
    # The deploy's two identities (ops/github-gcp/bootstrap.py): the plan reads the key, and so may the apply.
    readers = [f'serviceAccount:{name}@{project}.iam.gserviceaccount.com' for name in ('qsb-deploy', 'qsb-plan')]
    for member, roles in [*((m, SIGNER_ROLES) for m in members), *((r, DEPLOY_ROLES) for r in readers)]:
        for role in roles:
            out.append(['gcloud', 'kms', 'keys', 'add-iam-policy-binding', KEY, '--keyring', KEY_RING, *where,
                        '--member', member, '--role', role, '--condition', 'None', '--quiet'])
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--project', default='qsb-app')
    p.add_argument('--region', default='europe-west2')
    p.add_argument('--signer', action='append', default=[], help='user:<email> allowed to sign sweeps (repeat)')
    p.add_argument('--apply', action='store_true')
    a = p.parse_args()
    check_project(a.project, a.region)

    def exists(*args):
        return subprocess.run(['gcloud', *args, '--project', a.project, '--location', a.region, '--format', 'value(name)'],
                              capture_output=True, text=True).returncode == 0

    if exists('kms', 'keys', 'describe', KEY, '--keyring', KEY_RING):
        raise SystemExit(f'{KEY} already exists in key ring {KEY_RING}; inspect it before changing anything')
    plan = commands(a.project, a.region, a.signer, create_key_ring=not exists('kms', 'keyrings', 'describe', KEY_RING))
    print(json.dumps({'commands': [' '.join(c) for c in plan], 'apply': a.apply}, indent=2), flush=True)
    if not a.apply:
        return
    for command in plan:
        subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
    print(json.dumps({'keyVersion': version_name(a.project, a.region),
                      'signers': signer_members(a.signer)}, indent=2))
    print('Next: set service_fee_signers to the same members, print the fee address with '
          '`npm run service-fee -- address`, then set service_fee_enabled = true.')


if __name__ == '__main__':
    main()
