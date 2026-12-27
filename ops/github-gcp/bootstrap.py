#!/usr/bin/env python3
"""Create what the GitHub deploy needs before Terraform can run: the state bucket, the image repository, the custom
roles, the Runpod and Slipstream secrets (empty), and the two service accounts GitHub's main branch impersonates
through Workload Identity Federation: qsb-plan, read-only, for any job of the deploy workflows, and qsb-deploy, which
changes the stack, for a job a reviewer approved on the qsb-deploy environment.

Run it as a project owner with gcloud, from a clean checkout whose commit is pushed. Plans by default; --apply runs
the commands. Never changes an existing identity: it stops if either service account, the pool or the state
bucket already exists. It prints no secret and adds no secret version: an operator adds those with
`gcloud secrets versions add` (see terraform/README.md).
"""
import argparse
import json
import re
import shlex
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
PLAN = 'qsb-plan'
# The GitHub environment whose required reviewer approves an apply (terraform/scripts/github_deploy.py requires one).
ENVIRONMENT = 'qsb-deploy'
# Where the plan job keeps each run's saved plan and raw logs in the state bucket: the only place it can write.
RECORDS_PREFIX = 'qsb/github-deploy/'
REPOSITORY = 'qsb'
STATE_BUCKET = 'qsb-app-tfstate'
# The Secret Manager secrets' resource names (never a value), created empty.
STORES = ['qsb-runpod', 'qsb-slipstream']
ISSUER = 'https://token.actions.githubusercontent.com'
# Only these workflows, on main, may plan and deploy (deploy.yml) or check the plan identity (gcp-auth.yml).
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
    # The API's Cloud Armor policy (terraform/web.tf, rate_limit_enabled).
    'roles/compute.securityAdmin',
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
# What a plan reads project-wide: the configuration and IAM policy of each resource Terraform manages or checks. It
# changes nothing, and reads no Firestore record, secret version or Cloud Logging entry. Stored objects are granted
# on the state bucket alone, below; the web bucket's are public.
PLAN_ROLE = {
    'qsbPlanRead': {
        'title': 'QSB plan read',
        'description': 'The plan job: read the configuration and IAM policy of the stack\'s resources. No write, '
                       'no Firestore record, no secret version, no Cloud Logging entry, no stored object.',
        'permissions': [
            'cloudscheduler.jobs.get',
            'compute.backendBuckets.get', 'compute.backendServices.get', 'compute.globalAddresses.get',
            'compute.globalForwardingRules.get', 'compute.regionNetworkEndpointGroups.get',
            'compute.securityPolicies.get', 'compute.sslCertificates.get', 'compute.sslPolicies.get', 'compute.targetHttpsProxies.get',
            'compute.urlMaps.get',
            'datastore.databases.get', 'datastore.databases.getMetadata', 'datastore.indexes.get',
            'datastore.indexes.list',
            'dns.managedZones.get', 'dns.resourceRecordSets.get', 'dns.resourceRecordSets.list',
            'iam.roles.get', 'iam.serviceAccounts.get', 'iam.serviceAccounts.getIamPolicy',
            'logging.logMetrics.get',
            'monitoring.alertPolicies.get',
            'resourcemanager.projects.get', 'resourcemanager.projects.getIamPolicy',
            'run.services.get', 'run.services.getIamPolicy',
            'secretmanager.secrets.get', 'secretmanager.secrets.getIamPolicy',
            'serviceusage.services.get', 'serviceusage.services.list',
            'storage.buckets.get', 'storage.buckets.getIamPolicy',
            'workflows.workflows.get',
        ],
    },
}


def check(project, region, repository, repository_id, subject_prefix):
    if not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]', project):
        raise SystemExit('The project is a Google Cloud project ID.')
    if not re.fullmatch(r'[a-z]+-[a-z]+[0-9]', region):
        raise SystemExit('The region is a Google Cloud region, such as europe-west2.')
    if not re.fullmatch(r'[A-Za-z0-9-]+/[A-Za-z0-9._-]+', repository):
        raise SystemExit('The repository is owner/name.')
    if not re.fullmatch(r'[0-9]+', repository_id):
        raise SystemExit('The repository ID is GitHub\'s numeric ID (gh api repos/<owner>/<name> --jq .id).')
    # repo:<owner>/<name>, or with GitHub's immutable IDs repo:<owner>@<owner-id>/<name>@<repository-id>.
    owner, name = repository.split('/')
    if not re.fullmatch(rf'repo:{re.escape(owner)}(@[0-9]+)?/{re.escape(name)}(@{repository_id})?', subject_prefix):
        raise SystemExit('The subject prefix is this repository\'s sub_claim_prefix '
                         '(gh api repos/<owner>/<name>/actions/oidc/customization/sub --jq .sub_claim_prefix).')


def custom_roles():
    roles = json.loads(ROLES.read_text())['customRoles']
    if set(roles) & (set(DEPLOY_STORE_ROLE) | set(PLAN_ROLE)):
        raise SystemExit('A records role shares a deploy role\'s name.')
    return {**roles, **DEPLOY_STORE_ROLE, **PLAN_ROLE}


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


def subjects(subject_prefix):
    """The subject GitHub gives a job's OIDC token, by service account. A job that names an environment gets that
    environment's subject, and GitHub starts it only once the environment's protection rules pass; any other job on
    main gets the branch's. So qsb-deploy is reachable only from a job on the environment, and that job can't use
    qsb-plan. The prefix is the repository's own (its sub_claim_prefix), which names the repository and, for a
    repository with immutable subjects, its and its owner's numeric IDs."""
    return {DEPLOY: f'{subject_prefix}:environment:{ENVIRONMENT}', PLAN: f'{subject_prefix}:ref:refs/heads/main'}


def records_condition():
    """Objects under the deploy records' prefix of the state bucket only: never the state or the tfvars."""
    return (f"expression=resource.name.startsWith('projects/_/buckets/{STATE_BUCKET}/objects/{RECORDS_PREFIX}'),"
            'title=qsb-plan-records')


def iam_condition(project):
    roles = ', '.join(f"'{r}'" for r in grantable(project))
    return {'expression': f"api.getAttribute('iam.googleapis.com/modifiedGrantsByRole', []).hasOnly([{roles}])",
            'title': 'qsb-grantable-roles', 'description': 'Only the roles terraform/policies/roles.json lists'}


def commands(project, region, repository, repository_id, subject_prefix, project_number='<project-number>'):
    """The gcloud commands, in order. project_number is read at --apply time and never printed."""
    check(project, region, repository, repository_id, subject_prefix)
    p = ['--project', project]
    sa = f'{DEPLOY}@{project}.iam.gserviceaccount.com'
    member = f'serviceAccount:{sa}'
    plan_sa = f'{PLAN}@{project}.iam.gserviceaccount.com'
    plan_member = f'serviceAccount:{plan_sa}'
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
                '--description', 'An approved GitHub deploy only, through Workload Identity Federation; no keys'])
    out.append(['gcloud', 'iam', 'service-accounts', 'create', PLAN, *p, '--display-name', 'QSB GitHub plan',
                '--description', 'GitHub main only, through Workload Identity Federation; read-only; no keys'])
    for role in DEPLOY_ROLES + [f'projects/{project}/roles/qsbDeploySecrets']:
        out.append(['gcloud', 'projects', 'add-iam-policy-binding', project, '--member', member, '--role', role,
                    '--condition', 'None', '--quiet'])
    out.append(['gcloud', 'projects', 'add-iam-policy-binding', project, '--member', member,
                '--role', 'roles/resourcemanager.projectIamAdmin', '--condition-from-file', CONDITION_FILE, '--quiet'])
    out.append(['gcloud', 'projects', 'add-iam-policy-binding', project, '--member', plan_member,
                '--role', f'projects/{project}/roles/qsbPlanRead', '--condition', 'None', '--quiet'])
    # The plan job pushes the image the plan names, and keeps the saved plan and its logs for the apply.
    for m in (member, plan_member):
        out.append(['gcloud', 'artifacts', 'repositories', 'add-iam-policy-binding', REPOSITORY, *p,
                    '--location', region, '--member', m, '--role', 'roles/artifactregistry.writer', '--quiet'])
    # The state, the tfvars and the deploy's records, to read; the records' prefix alone, to add to.
    out.append(['gcloud', 'storage', 'buckets', 'add-iam-policy-binding', f'gs://{STATE_BUCKET}', *p,
                '--member', plan_member, '--role', 'roles/storage.objectViewer', '--condition', 'None'])
    out.append(['gcloud', 'storage', 'buckets', 'add-iam-policy-binding', f'gs://{STATE_BUCKET}', *p,
                '--member', plan_member, '--role', 'roles/storage.objectCreator',
                '--condition', records_condition()])
    out.append(['gcloud', 'iam', 'workload-identity-pools', 'create', POOL, *p, '--location', 'global',
                '--display-name', 'GitHub Actions'])
    out.append(['gcloud', 'iam', 'workload-identity-pools', 'providers', 'create-oidc', PROVIDER, *p,
                '--location', 'global', '--workload-identity-pool', POOL, '--issuer-uri', ISSUER,
                '--attribute-mapping', 'google.subject=assertion.sub,attribute.repository=assertion.repository',
                '--attribute-condition', attribute_condition(repository, repository_id)])
    for name, subject in sorted(subjects(subject_prefix).items()):
        principal = (f'principal://iam.googleapis.com/projects/{project_number}/locations/global/'
                     f'workloadIdentityPools/{POOL}/subject/{subject}')
        out.append(['gcloud', 'iam', 'service-accounts', 'add-iam-policy-binding',
                    f'{name}@{project}.iam.gserviceaccount.com', *p, '--member', principal,
                    '--role', 'roles/iam.workloadIdentityUser', '--condition', 'None', '--quiet'])
    return out


# A resource IAM has just created (a service account, the pool) can take a minute or two to become visible to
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
    a.add_argument('--subject-prefix', required=True)
    a.add_argument('--apply', action='store_true')
    a = a.parse_args()
    check(a.project, a.region, a.repository, a.repository_id, a.subject_prefix)
    if subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT, text=True).strip():
        raise SystemExit('Commit and push the clean checkout before bootstrap')
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    plan = commands(a.project, a.region, a.repository, a.repository_id, a.subject_prefix)
    print(json.dumps({'commit': commit, 'commands': [shlex.join(c) for c in plan],
                      'condition': iam_condition(a.project), 'apply': a.apply}, indent=2), flush=True)
    if not a.apply:
        return

    def exists(*args):
        return subprocess.run(['gcloud', *args, '--project', a.project], capture_output=True).returncode == 0

    # Fail closed if a same-named identity or the state already exists; reconcile it separately.
    for what, args in [('The deploy service account', ['iam', 'service-accounts', 'describe',
                                                       f'{DEPLOY}@{a.project}.iam.gserviceaccount.com']),
                       ('The plan service account', ['iam', 'service-accounts', 'describe',
                                                     f'{PLAN}@{a.project}.iam.gserviceaccount.com']),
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
        plan = commands(a.project, a.region, a.repository, a.repository_id, a.subject_prefix, number)
        for step, command in enumerate(plan, 1):
            error = run([condition.name if c == CONDITION_FILE else c for c in command])
            if error is not None:
                # The project number stays out of the output.
                sys.stderr.write(error.replace(number, '<project-number>'))
                raise SystemExit(f'Step {step} of {len(plan)} failed; steps 1 to {step - 1} are applied. Fix the '
                                 f'cause, then run the plan\'s commands from step {step} on by hand: a re-run '
                                 'refuses, since a service account or the state bucket now exists.')
    print('Done. Set the GitHub secrets QSB_GCP_WORKLOAD_IDENTITY_PROVIDER (the provider\'s full name, from '
          f'`gcloud iam workload-identity-pools providers describe {PROVIDER} --workload-identity-pool {POOL} '
          '--location global --format "value(name)"`), QSB_GCP_PLAN_SERVICE_ACCOUNT and QSB_GCP_SERVICE_ACCOUNT, '
          'then run gcp-auth.yml.')


if __name__ == '__main__':
    main()
