#!/usr/bin/env python3
"""Create what the GitHub deploy needs before Terraform can run: the state bucket, the image repository, the custom
roles, the Runpod and Slipstream secrets (empty), and the qsb-deploy service account that GitHub's main branch
impersonates through Workload Identity Federation.

Run it as a project owner with gcloud, from a clean checkout whose commit is pushed. Plans by default; --apply runs
the commands. Never changes an existing identity: it stops if the deploy service account, the pool or the state
bucket already exists. It prints no secret and adds no secret version: an operator adds those with
`gcloud secrets versions add` (see terraform/README.md).
"""
import argparse
import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ROLES = ROOT / 'terraform' / 'policies' / 'roles.json'
POOL = 'github'
PROVIDER = 'qsb-app'
DEPLOY = 'qsb-deploy'
REPOSITORY = 'qsb'
STATE_BUCKET = 'qsb-app-tfstate'
# The Secret Manager secrets' resource names (never a value), created empty.
STORES = ['qsb-runpod', 'qsb-slipstream']
ISSUER = 'https://token.actions.githubusercontent.com'
# Only these workflows, on main, may deploy (deploy.yml) or check the identity (gcp-auth.yml).
WORKFLOWS = ['deploy.yml', 'gcp-auth.yml']
# APIs the bootstrap and a first plan need before Terraform can enable the rest (terraform/versions.tf): the
# secrets created below, and the Cloud KMS fee key and Cloud DNS zone the plan reads.
APIS = [
    'artifactregistry.googleapis.com', 'cloudkms.googleapis.com', 'cloudresourcemanager.googleapis.com',
    'dns.googleapis.com', 'iam.googleapis.com', 'iamcredentials.googleapis.com', 'secretmanager.googleapis.com',
    'serviceusage.googleapis.com', 'storage.googleapis.com', 'sts.googleapis.com',
]
# What Terraform manages, and nothing it doesn't. Project IAM is limited by condition below; secrets by the custom
# role, which can read a secret's metadata and policy but never a version's payload.
DEPLOY_ROLES = [
    'roles/cloudscheduler.admin',
    'roles/compute.loadBalancerAdmin',
    'roles/datastore.owner',
    'roles/dns.admin',
    'roles/iam.roleViewer',
    'roles/iam.serviceAccountAdmin',
    'roles/iam.serviceAccountUser',
    'roles/logging.configWriter',
    'roles/monitoring.alertPolicyEditor',
    'roles/run.admin',
    'roles/serviceusage.serviceUsageAdmin',
    'roles/storage.admin',
    'roles/workflows.admin',
]
DEPLOY_STORE_ROLE = {
    'qsbDeploySecrets': {
        'title': 'QSB deploy secrets',
        'description': 'The deploy: read a secret\'s metadata and grant access to it. Never a secret version.',
        'permissions': ['secretmanager.secrets.get', 'secretmanager.secrets.getIamPolicy',
                        'secretmanager.secrets.setIamPolicy'],
    },
}


def check(project, region, repository, repository_id):
    if not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]', project):
        raise SystemExit('The project is a Google Cloud project ID.')
    if not re.fullmatch(r'[a-z]+-[a-z]+[0-9]', region):
        raise SystemExit('The region is a Google Cloud region, such as europe-west2.')
    if not re.fullmatch(r'[A-Za-z0-9-]+/[A-Za-z0-9._-]+', repository):
        raise SystemExit('The repository is owner/name.')
    if not re.fullmatch(r'[0-9]+', repository_id):
        raise SystemExit('The repository ID is GitHub\'s numeric ID (gh api repos/<owner>/<name> --jq .id).')


def custom_roles():
    roles = json.loads(ROLES.read_text())['customRoles']
    if set(roles) & set(DEPLOY_STORE_ROLE):
        raise SystemExit('A records role shares the deploy role\'s name.')
    return {**roles, **DEPLOY_STORE_ROLE}


def grantable(project):
    """The project roles Terraform may grant: the records roles and the predefined roles roles.json lists."""
    policy = json.loads(ROLES.read_text())
    return sorted([f'projects/{project}/roles/{r}' for r in policy['customRoles']] + policy['grantableProjectRoles'])


def attribute_condition(repository, repository_id):
    """GitHub's OIDC token for this repository's main branch and these workflows only. The numeric ID keeps a
    repository later created under the same name out. workflow_ref names the workflow file the run started from;
    GitHub documents job_workflow_ref only for jobs that call a reusable workflow, and these jobs don't."""
    refs = ', '.join(f"'{repository}/.github/workflows/{w}@refs/heads/main'" for w in WORKFLOWS)
    return (f"assertion.repository == '{repository}' && assertion.repository_id == '{repository_id}' && "
            f"assertion.ref == 'refs/heads/main' && assertion.workflow_ref in [{refs}]")


# Stands for the file main() writes iam_condition() to: gcloud's --condition splits its value at commas.
CONDITION_FILE = '<condition-file>'


def iam_condition(project):
    roles = ', '.join(f"'{r}'" for r in grantable(project))
    return {'expression': f"api.getAttribute('iam.googleapis.com/modifiedGrantsByRole', []).hasOnly([{roles}])",
            'title': 'qsb-grantable-roles', 'description': 'Only the roles terraform/policies/roles.json lists'}


def commands(project, region, repository, repository_id, project_number='<project-number>'):
    """The gcloud commands, in order. project_number is read at --apply time and never printed."""
    check(project, region, repository, repository_id)
    p = ['--project', project]
    sa = f'{DEPLOY}@{project}.iam.gserviceaccount.com'
    member = f'serviceAccount:{sa}'
    out = [['gcloud', 'services', 'enable', *APIS, *p]]
    out.append(['gcloud', 'storage', 'buckets', 'create', f'gs://{STATE_BUCKET}', *p, '--location', region,
                '--uniform-bucket-level-access', '--public-access-prevention', '--default-storage-class', 'STANDARD'])
    out.append(['gcloud', 'storage', 'buckets', 'update', f'gs://{STATE_BUCKET}', *p, '--versioning'])
    out.append(['gcloud', 'artifacts', 'repositories', 'create', REPOSITORY, *p, '--location', region,
                '--repository-format', 'docker', '--immutable-tags', '--description', 'QSB runtime image'])
    for name, role in sorted(custom_roles().items()):
        out.append(['gcloud', 'iam', 'roles', 'create', name, *p, '--title', role['title'],
                    '--description', role['description'], '--permissions', ','.join(role['permissions']),
                    '--stage', 'GA'])
    for store in STORES:
        out.append(['gcloud', 'secrets', 'create', store, *p, '--replication-policy', 'user-managed',
                    '--locations', region, '--labels', 'application=qsb'])
    out.append(['gcloud', 'iam', 'service-accounts', 'create', DEPLOY, *p, '--display-name', 'QSB GitHub deploy',
                '--description', 'GitHub main only, through Workload Identity Federation; no keys'])
    for role in DEPLOY_ROLES + [f'projects/{project}/roles/qsbDeploySecrets']:
        out.append(['gcloud', 'projects', 'add-iam-policy-binding', project, '--member', member, '--role', role,
                    '--condition', 'None', '--quiet'])
    out.append(['gcloud', 'projects', 'add-iam-policy-binding', project, '--member', member,
                '--role', 'roles/resourcemanager.projectIamAdmin', '--condition-from-file', CONDITION_FILE, '--quiet'])
    out.append(['gcloud', 'artifacts', 'repositories', 'add-iam-policy-binding', REPOSITORY, *p, '--location', region,
                '--member', member, '--role', 'roles/artifactregistry.writer', '--quiet'])
    out.append(['gcloud', 'iam', 'workload-identity-pools', 'create', POOL, *p, '--location', 'global',
                '--display-name', 'GitHub Actions'])
    out.append(['gcloud', 'iam', 'workload-identity-pools', 'providers', 'create-oidc', PROVIDER, *p,
                '--location', 'global', '--workload-identity-pool', POOL, '--issuer-uri', ISSUER,
                '--attribute-mapping', 'google.subject=assertion.sub,attribute.repository=assertion.repository',
                '--attribute-condition', attribute_condition(repository, repository_id)])
    principal = (f'principalSet://iam.googleapis.com/projects/{project_number}/locations/global/'
                 f'workloadIdentityPools/{POOL}/attribute.repository/{repository}')
    out.append(['gcloud', 'iam', 'service-accounts', 'add-iam-policy-binding', sa, *p, '--member', principal,
                '--role', 'roles/iam.workloadIdentityUser', '--condition', 'None', '--quiet'])
    return out


# A resource IAM has just created (the deploy service account, the pool) can take a minute or two to become visible to
# the next command, which then fails saying it does not exist. Only that failure is retried: every command it applies
# to is a create that didn't happen or a binding that is safe to repeat.
PROPAGATION = re.compile(r'does not exist|NOT_FOUND')
ATTEMPTS = 18
WAIT_SECONDS = 10


def run(command, runner=subprocess.run, sleep=time.sleep):
    """Run one command, retrying while an earlier command's resource propagates. Returns the step's error, or None."""
    for attempt in range(1, ATTEMPTS + 1):
        result = runner(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        if result.returncode == 0:
            return None
        if attempt == ATTEMPTS or not PROPAGATION.search(result.stderr or ''):
            return result.stderr or f'exit status {result.returncode}'
        sleep(WAIT_SECONDS)
    return None


def main():
    a = argparse.ArgumentParser(description=__doc__)
    a.add_argument('--project', default='qsb-app')
    a.add_argument('--region', default='europe-west2')
    a.add_argument('--repository', default='starknet-innovation/qsb-app')
    a.add_argument('--repository-id', required=True)
    a.add_argument('--apply', action='store_true')
    a = a.parse_args()
    check(a.project, a.region, a.repository, a.repository_id)
    if subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT, text=True).strip():
        raise SystemExit('Commit and push the clean checkout before bootstrap')
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    plan = commands(a.project, a.region, a.repository, a.repository_id)
    print(json.dumps({'commit': commit, 'commands': [' '.join(c) for c in plan],
                      'condition': iam_condition(a.project), 'apply': a.apply}, indent=2), flush=True)
    if not a.apply:
        return

    def exists(*args):
        return subprocess.run(['gcloud', *args, '--project', a.project], capture_output=True).returncode == 0

    # Fail closed if a same-named identity or the state already exists; reconcile it separately.
    for what, args in [('The deploy service account', ['iam', 'service-accounts', 'describe',
                                                       f'{DEPLOY}@{a.project}.iam.gserviceaccount.com']),
                       ('The workload identity pool', ['iam', 'workload-identity-pools', 'describe', POOL,
                                                       '--location', 'global']),
                       ('The state bucket', ['storage', 'buckets', 'describe', f'gs://{STATE_BUCKET}'])]:
        if exists(*args):
            raise SystemExit(f'{what} already exists; inspect it before changing anything')
    number = subprocess.check_output(['gcloud', 'projects', 'describe', a.project, '--format', 'value(projectNumber)'],
                                     text=True).strip()
    with tempfile.NamedTemporaryFile('w', suffix='.json') as condition:
        json.dump(iam_condition(a.project), condition)
        condition.flush()
        plan = commands(a.project, a.region, a.repository, a.repository_id, number)
        for step, command in enumerate(plan, 1):
            error = run([condition.name if c == CONDITION_FILE else c for c in command])
            if error is not None:
                # The project number stays out of the output.
                sys.stderr.write(error.replace(number, '<project-number>'))
                raise SystemExit(f'Step {step} of {len(plan)} failed; steps 1 to {step - 1} are applied. Fix the '
                                 f'cause, then run the plan\'s commands from step {step} on by hand: a re-run '
                                 'refuses, since the deploy service account or the state bucket now exists.')
    print('Done. Set the GitHub secrets QSB_GCP_WORKLOAD_IDENTITY_PROVIDER (the provider\'s full name, from '
          f'`gcloud iam workload-identity-pools providers describe {PROVIDER} --workload-identity-pool {POOL} '
          '--location global --format "value(name)"`) and QSB_GCP_SERVICE_ACCOUNT, then run gcp-auth.yml.')


if __name__ == '__main__':
    main()
