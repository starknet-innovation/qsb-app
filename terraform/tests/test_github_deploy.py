"""Offline checks that the deploy workflow's helpers never let identifying values into the public Actions log."""
import base64
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import github_deploy as gd  # noqa: E402

NUMBER = '123456789012'
DEPLOY = 'qsb-deploy@qsb-app.iam.gserviceaccount.com'
OPERATOR = 'user:alice@example.org'
ENDPOINT = 'abcdefghij1234'
IMAGE = 'ghcr.io/starknet-innovation/qsb-app-grinder@sha256:' + '1' * 64
SERVICE_URL = 'https://qsb-coordinator-abcdefghij-nw.a.run.app'
LEAKS = [NUMBER, DEPLOY, 'alice@example.org', SERVICE_URL, 'github-pool']


def plan():
    return {
        'variables': {'mainnet_enabled': {'value': True}, 'exact_submit_enabled': {'value': False},
                      'network': {'value': 'mainnet'}, 'runpod_api_key_secret': {'value': 'qsb-runpod'},
                      'runpod_endpoint_id': {'value': ENDPOINT}, 'operator_members': {'value': [OPERATOR]}},
        'resource_changes': [
            {'address': 'google_cloud_run_v2_service.app["api"]', 'mode': 'managed', 'type': 'google_cloud_run_v2_service',
             'change': {'actions': ['update'],
                        'before': {'template': [{'containers': [{'env': [{'name': 'QSB_MAINNET_ENABLED', 'value': 'false'}]}]}],
                                   'labels': {'a': '1'}},
                        'after': {'template': [{'containers': [{'env': [{'name': 'QSB_MAINNET_ENABLED', 'value': 'true'}]}]}],
                                  'labels': {'a': '2'}},
                        'after_unknown': {'update_time': True}}},
            {'address': 'google_firestore_database.records', 'mode': 'managed', 'type': 'google_firestore_database',
             'change': {'actions': ['update'], 'before': {'labels': {'a': '1'}}, 'after': {'labels': {'a': '2'}},
                        'after_unknown': {}}},
            {'address': f'google_project_iam_member.operator["records {OPERATOR}"]', 'mode': 'managed',
             'type': 'google_project_iam_member',
             'change': {'actions': ['delete', 'create'], 'before': {'member': OPERATOR}, 'after': {'member': OPERATOR},
                        'after_unknown': {}}},
            {'address': 'google_compute_url_map.web', 'mode': 'managed', 'type': 'google_compute_url_map',
             'change': {'actions': ['no-op'], 'before': {'id': 'x'}, 'after': {'id': 'x'}}},
            {'address': 'data.google_iam_role.records', 'mode': 'data', 'type': 'google_iam_role',
             'change': {'actions': ['read'], 'before': None, 'after': {}}},
        ],
    }


class Redaction(unittest.TestCase):
    def test_identifying_values_are_redacted(self):
        text = (f'Error: Permission denied on projects/{NUMBER}/secrets/qsb-runpod for {DEPLOY} '
                f'(user alice@example.org), calling {SERVICE_URL}/ with '
                f'projects/{NUMBER}/locations/global/workloadIdentityPools/github-pool/providers/qsb-app, '
                'token ya29.a0AfH6SMexample-token, '
                'google_cloud_run_v2_service.app["api"]: Modifications complete after 2s [id=projects/qsb-app/services/qsb-api], '
                'request 0f8fad5b-d9cb-469f-a165-70867728950e')
        out = gd.redact(text, [])
        for leak in LEAKS + ['ya29.a0AfH6SMexample', '0f8fad5b', '[id=projects']:
            self.assertNotIn(leak, out)
        self.assertIn('Permission denied', out)
        self.assertIn('google_cloud_run_v2_service.app["api"]', out)

    def test_recorded_literals_are_redacted_first(self):
        self.assertEqual(gd.redact('bucket my-state-bucket and qsb-app', ['my-state-bucket']),
                         'bucket <redacted> and qsb-app')

    def test_masks_cover_members_and_ids_but_not_plain_settings(self):
        with tempfile.TemporaryDirectory() as d:
            tfvars, record = Path(d, 'app.tfvars.json'), Path(d, 'redact.txt')
            tfvars.write_text(json.dumps({
                'project': 'qsb-app', 'region': 'europe-west2', 'network': 'mainnet', 'domain': 'qsbvault.app',
                'operator_members': [OPERATOR], 'runpod_api_key_secret': 'qsb-runpod', 'mainnet_enabled': True,
                'alert_notification_channels': [f'projects/qsb-app/notificationChannels/{NUMBER}'],
                'runpod_endpoint_id': ENDPOINT, 'grinder_image': IMAGE}))
            os.environ['QSB_REDACT_FILE'] = str(record)
            try:
                lines = gd.masks(tfvars)
                recorded = gd.literals()
            finally:
                del os.environ['QSB_REDACT_FILE']
        masked = {l.removeprefix('::add-mask::') for l in lines}
        self.assertTrue(all(l.startswith('::add-mask::') for l in lines))
        self.assertLessEqual({OPERATOR, ENDPOINT, IMAGE, f'projects/qsb-app/notificationChannels/{NUMBER}'}, masked)
        self.assertFalse({'qsb-app', 'europe-west2', 'mainnet', 'qsbvault.app', 'qsb-runpod'} & masked)
        self.assertEqual(set(recorded), masked)


class ProviderErrors(unittest.TestCase):
    def test_ids_the_provider_names_in_parentheses_are_redacted(self):
        out = gd.redact('│ Error: reading Service (qsb-coordinator-x7): googleapi: Error 403\n'
                        'Error: waiting for Workflow (qsb-withdrawal-1) to update', [])
        for leak in ('qsb-coordinator-x7', 'qsb-withdrawal-1'):
            self.assertNotIn(leak, out)
        self.assertIn('reading Service (<id>)', out)

    def test_token_fields_never_survive(self):
        out = gd.redact('{"access_token": "abc.def", "private_key": "-----BEGIN"}', [])
        self.assertNotIn('abc.def', out)
        self.assertNotIn('BEGIN', out)

    def test_the_deploy_checks_own_hints_survive(self):
        text = 'qsb-coordinator must take ingress INGRESS_TRAFFIC_INTERNAL_ONLY'
        self.assertEqual(gd.redact(text, []), text)

    def test_every_output_but_the_commit_is_masked(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d, 'outputs.json')
            path.write_text(json.dumps({
                'web_ip': {'value': {'IPV4': '203.0.113.10'}}, 'frontend_bucket': {'value': 'qsb-app-web'},
                'app_url': {'value': 'https://qsbvault.app'}, 'source_commit': {'value': 'f' * 40},
                'gpu_limits': {'value': {'workersMax': 30}}, 'transactions_enabled': {'value': True}}))
            masked = {l.removeprefix('::add-mask::') for l in gd.output_masks(path)}
        self.assertEqual(masked, {'203.0.113.10', 'qsb-app-web', 'https://qsbvault.app'})


class Summary(unittest.TestCase):
    def setUp(self):
        self.out = gd.summary(plan(), 'abc1234', 'f' * 64)

    def test_summary_names_changes_without_values(self):
        for leak in LEAKS + [ENDPOINT, "'true'"]:
            self.assertNotIn(leak, self.out)
        self.assertIn('`template[0].containers[0].env[0].value`', self.out)
        self.assertIn('`update_time`', self.out)

    def test_switches_are_shown_and_other_variables_are_not(self):
        self.assertIn('| `mainnet_enabled` | `true` |', self.out)
        self.assertIn('| `exact_submit_enabled` | `false` |', self.out)
        self.assertNotIn('runpod_api_key_secret', self.out)
        self.assertNotIn('runpod_endpoint_id', self.out)
        self.assertNotIn('operator_members', self.out)

    def test_label_only_updates_and_replacements(self):
        self.assertIn('Labels only: 1 × `google_firestore_database`.', self.out)
        self.assertNotIn('google_firestore_database.records', self.out)
        self.assertIn('**0 destroyed and 1 replaced: check these before approving.**', self.out)
        self.assertIn('google_project_iam_member.operator["records user:<email>"]', self.out)
        self.assertIn('1 replace, 2 update', self.out)
        self.assertNotIn('google_compute_url_map.web', self.out)
        self.assertNotIn('google_iam_role', self.out)

    def test_no_changes(self):
        self.assertIn('No changes.', gd.summary({'resource_changes': [], 'variables': {}}))


class Approval(unittest.TestCase):
    def test_only_required_reviewers_count(self):
        self.assertEqual(gd.approvers({'protection_rules': [
            {'type': 'wait_timer', 'wait_timer': 5},
            {'type': 'required_reviewers', 'reviewers': [{'type': 'User', 'reviewer': {'login': 'owner'}}]}]}), 1)
        self.assertEqual(gd.approvers({'protection_rules': [{'type': 'branch_policy'}]}), 0)
        self.assertEqual(gd.approvers({'protection_rules': [{'type': 'required_reviewers', 'reviewers': []}]}), 0)
        self.assertEqual(gd.approvers({'name': 'qsb-deploy'}), 0)
        self.assertEqual(gd.approvers(None), 0)


class Subjects(unittest.TestCase):
    POOL = f'iam.googleapis.com/projects/{NUMBER}/locations/global/workloadIdentityPools/github'

    def policy(self, *members, role='roles/iam.workloadIdentityUser', **extra):
        return {'bindings': [{'role': role, 'members': list(members), **extra}], 'etag': 'x', 'version': 1}

    POOL_PATH = POOL.removeprefix('iam.googleapis.com/')
    PROVIDER = f'{POOL_PATH}/providers/qsb-app'
    PREFIX = 'repo:starknet-innovation@1/qsb-app@2'
    MAIN, ENV = ':ref:refs/heads/main', ':environment:qsb-deploy'

    def subject(self, suffix, prefix=PREFIX, pool=None):
        return f'principal://{pool or self.POOL}/subject/{prefix}{suffix}'

    def test_one_subject_and_nothing_else_passes(self):
        self.assertEqual(gd.single_subject(self.policy(self.subject(self.ENV)), self.POOL_PATH, self.ENV), self.PREFIX)
        self.assertEqual(gd.single_subject(self.policy(self.subject(self.MAIN, 'repo:o/r')), self.POOL_PATH, self.MAIN), 'repo:o/r')

    def test_anything_wider_is_refused(self):
        subject = self.subject(self.MAIN)
        repository = f'principalSet://{self.POOL}/attribute.repository/starknet-innovation/qsb-app'
        wider = {
            'a whole repository': self.policy(repository),
            'a whole pool': self.policy(f'principalSet://{self.POOL}/*'),
            'a second subject': self.policy(subject, self.subject(self.MAIN, 'repo:o/r')),
            'a repository beside the subject': self.policy(subject, repository),
            'a user': self.policy('user:alice@example.org'),
            'another role': self.policy(subject, role='roles/iam.serviceAccountTokenCreator'),
            'a second binding': {'bindings': self.policy(subject)['bindings'] + self.policy(
                'user:alice@example.org', role='roles/iam.serviceAccountTokenCreator')['bindings']},
            'a condition': self.policy(subject, condition={'expression': 'true'}),
            'another pool': self.policy(self.subject(self.MAIN, pool=self.POOL + '2')),
            'the environment\'s subject': self.policy(self.subject(self.ENV)),
            'a longer subject': self.policy(subject + '2'),
            'another branch': self.policy(self.subject(':ref:refs/heads/other:ref:refs/heads/main')),
            'no binding': {'etag': 'x'},
            'nothing': None,
        }
        for what, policy in wider.items():
            with self.subTest(what):
                self.assertIsNone(gd.single_subject(policy, self.POOL_PATH, self.MAIN))

    def test_each_account_takes_its_own_subject_of_one_repository(self):
        plan, deploy = self.policy(self.subject(self.MAIN)), self.policy(self.subject(self.ENV))
        self.assertTrue(gd.subjects_split(self.PROVIDER, plan, deploy))
        for provider in (None, '', self.POOL_PATH, self.PROVIDER.replace(NUMBER, NUMBER[::-1]),
                         self.PROVIDER.replace('/github/', '/other/')):
            self.assertFalse(gd.subjects_split(provider, plan, deploy))
        refused = {
            'swapped': (deploy, plan),
            'both the branch': (plan, plan),
            'both the environment': (deploy, deploy),
            'another repository\'s environment': (plan, self.policy(self.subject(self.ENV, 'repo:o/r'))),
            'another environment': (plan, self.policy(self.subject(':environment:other'))),
            'a wide deploy': (plan, self.policy(f'principalSet://{self.POOL}/*')),
            'a wide plan': (self.policy(f'principalSet://{self.POOL}/*'), deploy),
            'no policies': (None, None),
        }
        for what, (p, d) in refused.items():
            with self.subTest(what):
                self.assertFalse(gd.subjects_split(self.PROVIDER, p, d))

    def test_the_command_fails_without_naming_the_policy(self):
        with tempfile.TemporaryDirectory() as d:
            plan, deploy, bad = Path(d, 'plan.json'), Path(d, 'deploy.json'), Path(d, 'bad.json')
            plan.write_text(json.dumps(self.policy(self.subject(self.MAIN))))
            deploy.write_text(json.dumps(self.policy(self.subject(self.ENV))))
            bad.write_text(json.dumps(self.policy(f'principalSet://{self.POOL}/attribute.repository/o/r')))
            os.environ['QSB_WIF_PROVIDER'] = self.PROVIDER
            self.addCleanup(os.environ.pop, 'QSB_WIF_PROVIDER', None)
            self.assertEqual(gd.main(['single-subject', str(plan), str(deploy)]), 0)
            for paths in ([plan, bad], [deploy, plan]):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(gd.main(['single-subject', *map(str, paths)]), 1)
                self.assertNotIn(NUMBER, out.getvalue())
            with self.assertRaises(SystemExit):
                gd.main(['single-subject', str(plan)])

    def test_a_tokens_subject_is_read_from_its_payload(self):
        payload = base64.urlsafe_b64encode(json.dumps({'sub': 'repo:o@1/r@2:environment:qsb-deploy'}).encode())
        self.assertEqual(gd.token_subject(f'e30.{payload.decode().rstrip("=")}.sig'),
                         'repo:o@1/r@2:environment:qsb-deploy')


class Run(unittest.TestCase):
    def test_failure_prints_only_the_redacted_errors(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d, 'plan.log')
            script = (f'print("Refreshing state... [id=projects/{NUMBER}/x]"); '
                      f'print("Error: Permission denied for {DEPLOY}"); print(""); '
                      'print("  with google_workflows_workflow.withdrawal,"); raise SystemExit(1)')
            out = subprocess.run([sys.executable, str(Path(gd.__file__)), 'run', str(log), '--',
                                  sys.executable, '-c', script], capture_output=True, text=True)
            self.assertEqual(out.returncode, 1)
            self.assertIn(DEPLOY, log.read_text())
        self.assertNotIn(NUMBER, out.stdout)
        self.assertNotIn(DEPLOY, out.stdout)
        self.assertNotIn('Refreshing state', out.stdout)
        self.assertIn('Error: Permission denied for <service-account>', out.stdout)
        self.assertIn('with google_workflows_workflow.withdrawal', out.stdout)

    def test_gcloud_errors_are_found(self):
        out = gd.error_excerpt('noise\nERROR: (gcloud.storage.cp) 403 for projects/123456789012\nmore')
        self.assertTrue(out.startswith('ERROR: (gcloud.storage.cp) 403 for projects/<project-number>'))

    def test_failure_shows_only_this_commands_output(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d, 'fetch.log')
            log.write_text('$ earlier\nError: an earlier failure that was handled\n')
            out = subprocess.run([sys.executable, str(Path(gd.__file__)), 'run', str(log), '--',
                                  sys.executable, '-c', 'print("Error: this one"); raise SystemExit(3)'],
                                 capture_output=True, text=True)
        self.assertEqual(out.returncode, 3)
        self.assertIn('Error: this one', out.stdout)
        self.assertNotIn('earlier failure', out.stdout)

    def test_success_prints_nothing_and_ok_codes_pass_through(self):
        with tempfile.TemporaryDirectory() as d:
            out = subprocess.run([sys.executable, str(Path(gd.__file__)), 'run', str(Path(d, 'plan.log')),
                                  '--ok', '0,2', '--', sys.executable, '-c', f'print("{NUMBER}"); raise SystemExit(2)'],
                                 capture_output=True, text=True)
        self.assertEqual((out.returncode, out.stdout), (2, ''))


if __name__ == '__main__':
    unittest.main()
