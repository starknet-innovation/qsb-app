"""Offline checks for the GitHub deploy identity's gcloud plan."""
import json
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bootstrap as b  # noqa: E402

REPO = 'starknet-innovation/qsb-app'
SA = 'qsb-deploy@qsb-app.iam.gserviceaccount.com'
PLAN_SA = 'qsb-plan@qsb-app.iam.gserviceaccount.com'
WORKFLOWS = Path(__file__).resolve().parents[2] / '.github' / 'workflows'


PREFIX = 'repo:starknet-innovation@456/qsb-app@123'


def plan(number='<project-number>'):
    return b.commands('qsb-app', 'europe-west2', REPO, '123', PREFIX, number)


def flag(command, name):
    return command[command.index(name) + 1]


class Bootstrap(unittest.TestCase):
    def test_state_bucket_is_private_versioned_and_regional(self):
        create = next(c for c in plan() if c[1:4] == ['storage', 'buckets', 'create'])
        self.assertEqual(create[4], 'gs://qsb-app-tfstate')
        self.assertIn('--uniform-bucket-level-access', create)
        self.assertIn('--public-access-prevention', create)
        self.assertEqual(flag(create, '--location'), 'europe-west2')
        self.assertTrue(any(c[1:4] == ['storage', 'buckets', 'update'] and '--versioning' in c for c in plan()))

    def test_image_repository_has_immutable_tags(self):
        repo = next(c for c in plan() if c[1:4] == ['artifacts', 'repositories', 'create'])
        self.assertEqual((repo[4], flag(repo, '--repository-format'), flag(repo, '--location')),
                         ('qsb', 'docker', 'europe-west2'))
        self.assertIn('--immutable-tags', repo)

    def test_custom_roles_are_roles_json_and_the_deploy_secrets_role(self):
        roles = {c[4]: c for c in plan() if c[1:4] == ['iam', 'roles', 'create']}
        records = json.loads(b.ROLES.read_text())['customRoles']
        self.assertEqual(set(roles), set(records) | {'qsbDeploySecrets', 'qsbPlanRead'})
        for name, role in records.items():
            self.assertEqual(flag(roles[name], '--permissions').split(','), role['permissions'])
        secrets = flag(roles['qsbDeploySecrets'], '--permissions').split(',')
        self.assertNotIn('secretmanager.versions.access', secrets)
        self.assertFalse([p for p in secrets if p.startswith('secretmanager.versions')])

    def test_secrets_are_regional_and_empty(self):
        created = [c for c in plan() if c[1:3] == ['secrets', 'create']]
        self.assertEqual([c[3] for c in created], ['qsb-runpod', 'qsb-slipstream'])
        for c in created:
            self.assertEqual((flag(c, '--replication-policy'), flag(c, '--locations')), ('user-managed', 'europe-west2'))
        self.assertFalse([c for c in plan() if c[1:3] == ['secrets', 'versions']])

    def test_deploy_roles_are_unconditional_except_project_iam(self):
        grants = [c for c in plan() if c[1:3] == ['projects', 'add-iam-policy-binding']
                  and flag(c, '--member') != f'serviceAccount:{PLAN_SA}']
        for c in grants:
            self.assertEqual(flag(c, '--member'), f'serviceAccount:{SA}')
        roles = {flag(c, '--role'): c for c in grants}
        for owner in ('roles/owner', 'roles/editor', 'roles/resourcemanager.projectIamAdmin'):
            self.assertNotIn(owner, b.DEPLOY_ROLES)
        self.assertFalse([r for r in roles if 'cloudkms' in r or 'secretmanager' in r])
        iam = roles['roles/resourcemanager.projectIamAdmin']
        self.assertEqual(flag(iam, '--condition-from-file'), b.CONDITION_FILE)
        for role, c in roles.items():
            if role != 'roles/resourcemanager.projectIamAdmin':
                self.assertEqual(flag(c, '--condition'), 'None')

    def test_project_iam_condition_allows_only_grantable_roles(self):
        expression = b.iam_condition('qsb-app')['expression']
        listed = re.findall(r"'([^']+)'", expression.split('hasOnly(')[1])
        policy = json.loads(b.ROLES.read_text())
        self.assertEqual(set(listed), {f'projects/qsb-app/roles/{r}' for r in policy['customRoles']}
                         | set(policy['grantableProjectRoles']))
        self.assertTrue(expression.startswith("api.getAttribute('iam.googleapis.com/modifiedGrantsByRole', [])"))
        self.assertNotIn('qsbDeploySecrets', expression)
        self.assertFalse([r for r in listed if r in ('roles/owner', 'roles/editor') or 'Admin' in r])

    def test_only_this_repositorys_main_branch_workflows_federate(self):
        provider = next(c for c in plan() if c[3:5] == ['providers', 'create-oidc'])
        self.assertEqual(flag(provider, '--issuer-uri'), 'https://token.actions.githubusercontent.com')
        condition = flag(provider, '--attribute-condition')
        for part in (f"assertion.repository == '{REPO}'", "assertion.repository_id == '123'",
                     "assertion.ref == 'refs/heads/main'",
                     f"'{REPO}/.github/workflows/deploy.yml@refs/heads/main'",
                     f"'{REPO}/.github/workflows/gcp-auth.yml@refs/heads/main'"):
            self.assertIn(part, condition)
        self.assertEqual(condition.count('.github/workflows/'), 2)
        # Direct (not reusable) workflows: GitHub's workflow_ref claim names their file.
        self.assertIn('assertion.workflow_ref in [', condition)
        self.assertNotIn('job_workflow_ref', condition)
        self.assertEqual(flag(provider, '--attribute-mapping'),
                         'google.subject=assertion.sub,attribute.repository=assertion.repository')

    def test_each_service_account_takes_one_subject_and_the_deploy_only_an_approved_job(self):
        bindings = [c for c in plan('987654321012') if c[1:4] == ['iam', 'service-accounts', 'add-iam-policy-binding']]
        pool = 'principal://iam.googleapis.com/projects/987654321012/locations/global/workloadIdentityPools/github'
        self.assertEqual({c[4]: flag(c, '--member') for c in bindings}, {
            SA: f'{pool}/subject/{PREFIX}:environment:qsb-deploy',
            PLAN_SA: f'{pool}/subject/{PREFIX}:ref:refs/heads/main'})
        self.assertEqual(len(bindings), 2)
        for c in bindings:
            self.assertEqual((flag(c, '--role'), flag(c, '--condition')), ('roles/iam.workloadIdentityUser', 'None'))
        # No binding takes every token of the repository or the pool: a job outside the environment gets qsb-plan only.
        self.assertFalse([c for c in plan() if any('principalSet://' in part for part in c)])

    def test_the_subject_prefix_is_this_repositorys(self):
        for prefix in (PREFIX, f'repo:{REPO}', 'repo:starknet-innovation@456/qsb-app'):
            b.check('qsb-app', 'europe-west2', REPO, '123', prefix)
        for prefix in ('repo:other/qsb-app', f'repo:{REPO}:ref:refs/heads/main', 'repo:starknet-innovation/qsb-app@999',
                       f'{REPO}', 'repo:starknet-innovation/qsb-app-fork', f'repo:{REPO}:environment:qsb-deploy', ''):
            with self.assertRaises(SystemExit, msg=prefix):
                b.check('qsb-app', 'europe-west2', REPO, '123', prefix)

    def test_the_plan_identity_only_reads_pushes_images_and_keeps_its_records(self):
        member = f'serviceAccount:{PLAN_SA}'
        granted = [c for c in plan() if member in c]
        self.assertEqual(sorted((' '.join(c[1:4]), flag(c, '--role')) for c in granted), [
            ('artifacts repositories add-iam-policy-binding', 'roles/artifactregistry.writer'),
            ('projects add-iam-policy-binding qsb-app', 'projects/qsb-app/roles/qsbPlanRead'),
            ('storage buckets add-iam-policy-binding', 'roles/storage.objectCreator'),
            ('storage buckets add-iam-policy-binding', 'roles/storage.objectViewer')])
        role = next(c for c in plan() if c[1:5] == ['iam', 'roles', 'create', 'qsbPlanRead'])
        permissions = flag(role, '--permissions').split(',')
        self.assertEqual(permissions, sorted(set(permissions)))
        for permission in permissions:
            self.assertRegex(permission, r'\.(get|list|getIamPolicy|getMetadata)$')
        # No record, secret version, log entry, key or token.
        self.assertFalse([p for p in permissions if p.startswith((
            'datastore.entities', 'secretmanager.versions', 'logging.logEntries', 'logging.logs', 'cloudkms',
            'storage.objects',
            'iam.serviceAccountKeys', 'iam.serviceAccounts.getAccessToken', 'iam.serviceAccounts.actAs'))])
        # Objects only in the state bucket: to read, and to add under the records' prefix.
        viewer, bucket = sorted((c for c in granted if c[1:3] == ['storage', 'buckets']), key=lambda c: flag(c, '--role'),
                                reverse=True)
        self.assertEqual((viewer[4], flag(viewer, '--role'), flag(viewer, '--condition')),
                         ('gs://qsb-app-tfstate', 'roles/storage.objectViewer', 'None'))
        self.assertEqual((bucket[4], flag(bucket, '--role')), ('gs://qsb-app-tfstate', 'roles/storage.objectCreator'))
        self.assertEqual(flag(bucket, '--condition'), "expression=resource.name.startsWith("
                         "'projects/_/buckets/qsb-app-tfstate/objects/qsb/github-deploy/'),title=qsb-plan-records")
        # gcloud splits --condition at commas: the expression has none of its own.
        self.assertEqual(flag(bucket, '--condition').count(','), 1)

    def test_the_workflows_use_the_identities_the_bootstrap_binds(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'terraform' / 'scripts'))
        import github_deploy
        self.assertEqual(github_deploy.ENVIRONMENT, b.ENVIRONMENT)
        deploy = (WORKFLOWS / 'deploy.yml').read_text()
        jobs = dict(re.findall(r'^  ([a-z]+):\n((?:    .*\n|\n)+)', deploy.split('\njobs:\n')[1], re.M))
        self.assertEqual(list(jobs), ['build', 'plan', 'apply'])
        # Only the apply job names the environment, so only it gets the subject qsb-deploy accepts.
        self.assertEqual([name for name, body in jobs.items() if re.search(r'^    environment:', body, re.M)], ['apply'])
        self.assertIn(f'    environment: {b.ENVIRONMENT}\n', jobs['apply'])
        self.assertNotIn('id-token', jobs['build'])
        self.assertNotIn('secrets.QSB_GCP_SERVICE_ACCOUNT', jobs['plan'])
        self.assertIn('service_account: ${{ secrets.QSB_GCP_PLAN_SERVICE_ACCOUNT }}', jobs['plan'])
        self.assertIn(f'== {PLAN_SA} ]]', jobs['plan'])
        self.assertIn('service_account: ${{ secrets.QSB_GCP_SERVICE_ACCOUNT }}', jobs['apply'])
        self.assertIn(f'== {SA} ]]', jobs['apply'])
        # The plan identity can't write the state, so the plan takes no lock.
        self.assertIn('-lock=false', jobs['plan'])
        self.assertIn(f'RECORD: {b.RECORDS_PREFIX}', jobs['plan'])
        # Every deploy checks, before any approval, that neither account takes more than its one subject.
        self.assertIn('single-subject "$RUNNER_TEMP/qsb-plan.policy.json" "$RUNNER_TEMP/qsb-deploy.policy.json"',
                      jobs['plan'])
        auth = (WORKFLOWS / 'gcp-auth.yml').read_text()
        self.assertNotIn('secrets.QSB_GCP_SERVICE_ACCOUNT', auth)
        self.assertNotIn('environment:', auth)
        self.assertIn(f'== {PLAN_SA} ]]', auth)

    def test_no_service_account_key_is_created(self):
        self.assertFalse([c for c in plan() if 'keys' in c and 'service-accounts' in c])

    def test_order_creates_before_granting(self):
        steps = [' '.join(c[1:4]) for c in plan()]
        self.assertLess(max(i for i, s in enumerate(steps) if s == 'iam service-accounts create'),
                        steps.index('projects add-iam-policy-binding qsb-app'))
        self.assertLess(steps.index('storage buckets create'), steps.index('storage buckets add-iam-policy-binding'))
        self.assertLess(max(i for i, s in enumerate(steps) if s == 'iam roles create'),
                        steps.index('projects add-iam-policy-binding qsb-app'))
        self.assertLess(steps.index('services enable artifactregistry.googleapis.com'), 1)

    def test_refuses_malformed_inputs(self):
        for args in [('QSB', 'europe-west2', REPO, '1'), ('qsb-app', 'eu-west-2', REPO, '1'),
                     ('qsb-app', 'europe-west2', 'qsb-app', '1'), ('qsb-app', 'europe-west2', REPO, 'abc')]:
            with self.assertRaises(SystemExit, msg=args):
                b.commands(*args, PREFIX)


class Apply(unittest.TestCase):
    def results(self, *outcomes):
        calls = []

        def runner(command, **_):
            calls.append(command)
            code, err = outcomes[min(len(calls), len(outcomes)) - 1]
            return type('R', (), {'returncode': code, 'stderr': err})()
        return calls, runner

    def test_retries_while_the_new_service_account_propagates(self):
        calls, runner = self.results((1, 'INVALID_ARGUMENT: Service account x does not exist.'), (0, ''))
        self.assertIsNone(b.run(['gcloud'], runner=runner, sleep=lambda _: None))
        self.assertEqual(len(calls), 2)

    def test_any_other_failure_stops_at_once(self):
        calls, runner = self.results((1, 'PERMISSION_DENIED'))
        self.assertEqual(b.run(['gcloud'], runner=runner, sleep=lambda _: None), 'PERMISSION_DENIED')
        self.assertEqual(len(calls), 1)

    def test_gives_up_after_the_bounded_attempts(self):
        calls, runner = self.results((1, 'NOT_FOUND'))
        self.assertEqual(b.run(['gcloud'], runner=runner, sleep=lambda _: None), 'NOT_FOUND')
        self.assertEqual(len(calls), b.ATTEMPTS)


if __name__ == '__main__':
    unittest.main()
