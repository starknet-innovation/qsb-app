"""Offline checks for check-single-pipeline.py on synthetic plans and edited copies of the Terraform source."""
import copy
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

_spec = importlib.util.spec_from_file_location('check_single_pipeline', Path(__file__).with_name('check-single-pipeline.py'))
check = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check)

SCRIPT = Path(__file__).resolve().parent / 'check-single-pipeline.py'
TERRAFORM = Path(__file__).resolve().parents[1]
PROJECT = 'qsb-app'
SA = lambda name: f'qsb-{name}@{PROJECT}.iam.gserviceaccount.com'
RUNPOD = f'projects/{PROJECT}/secrets/qsb-runpod/versions/latest'
SLIPSTREAM = f'projects/{PROJECT}/secrets/qsb-slipstream/versions/latest'
PROVIDER = {'RUNPOD_ENDPOINT_ID': 'abcdefghij1234', 'RUNPOD_API_KEY_SECRET': RUNPOD,
            'QSB_GRINDER_IMAGE': 'ghcr.io/starknet-innovation/qsb-app-grinder@sha256:' + '1' * 64,
            'QSB_GRINDER_COMMIT': check.PQB_COMMIT}


def row(kind, name, index=None, /, **values):
    out = {'type': kind, 'name': name, 'mode': 'managed', 'values': values,
           'address': f'{kind}.{name}' + (f'["{index}"]' if isinstance(index, str) else f'[{index}]' if index is not None else '')}
    if index is not None:
        out['index'] = index
    return out


def workflow_source(edit=None, **changes):
    task = {'try': {'call': 'http.post', 'args': {'url': '${sys.get_env("COORDINATOR_URL")}', 'auth': {'type': 'OIDC'},
                                                  'body': '${state}', 'timeout': 110}, 'result': 'response'},
            'retry': {'predicate': '${throttled}', 'max_retries': 6, 'backoff': {'initial_delay': 3}},
            'except': copy.deepcopy(check.OPERATOR_FAILURE)}
    task.update(changes)
    source = {'main': {'params': ['input'], 'steps': [
        {'init': {'assign': [{'state': '${input}'}, dict(check.RESTART_COUNT)]}}, {'coordinateSearch': task}, {'nextState': {'assign': [{'state': '${response.body}'}]}},
        {'waitForCompute': {'call': 'sys.sleep', 'args': {'seconds': '${state.waitSeconds}'}, 'next': 'coordinateSearch'}},
        {'saveContinuation': {'assign': [{'continuation': {
            'polls': 0, 'restarts': '${restarts}', 'providerUnavailableSince': '${map.get(state, "providerUnavailableSince")}'}}]}},
        {'continueSearch': copy.deepcopy(CONTINUE_SEARCH)}, {'finished': {'return': '${state.done}'}},
        {'restartSearch': copy.deepcopy(check.RESTART_SEARCH)},
        {'waitForCoordinator': {'call': 'sys.sleep', 'args': {'seconds': 390}, 'next': 'coordinateSearch'}}]},
        'throttled': {'params': ['e'], 'steps': copy.deepcopy(check.THROTTLED)}}
    if edit:
        edit({name: body for step in source['main']['steps'] for name, body in step.items()})
    return json.dumps(source)


CONTINUE_SEARCH = {'call': 'http.post', 'args': {'url': check.CONTINUATION_URL, 'auth': {'type': 'OAuth2'},
                                                 'body': {'argument': '${json.encode_to_string(continuation)}'}},
                   'next': 'finished'}
TIMEOUTS = {'api': 120, 'coordinator': 300, 'webhooks': 120}


def service(name, env, ingress=None, iam_disabled=None):
    env = dict(env, GOOGLE_CLOUD_PROJECT=PROJECT, FIRESTORE_DATABASE='(default)', RECORDS_COLLECTION='records',
               QSB_SERVICE=name)
    if name != 'api':
        env |= {'QSB_REQUEST_TIMEOUT_SECONDS': str(TIMEOUTS[name]), 'QSB_HANDLER_BUDGET_SECONDS': str(check.HANDLER_BUDGETS[name])}
    return row('google_cloud_run_v2_service', 'app', name, name=f'qsb-{name}',
               ingress=ingress or check.SERVICE_INGRESS[name],
               invoker_iam_disabled=(name == 'api') if iam_disabled is None else iam_disabled,
               template=[{'service_account': SA(name), 'max_instance_request_concurrency': 1, 'timeout': f'{TIMEOUTS.get(name, 120)}s',
                          'scaling': [{'max_instance_count': 2}],
                          'containers': [{'env': [{'name': k, 'value': v, 'value_source': []} for k, v in env.items()],
                                          'resources': [{'cpu_idle': name == 'api'}]}]}])


def rows(provider=False, miner=False, dispatcher=False):
    gpu = {key: str(check.GPU_SPEND[field]) for key, field in check.GPU_ENV.items()}
    api_env = {'QSB_MAINNET_ENABLED': 'false', 'WORKFLOW_NAME': 'w'} | ({'SLIPSTREAM_SECRET': SLIPSTREAM} if miner else {})
    out = [
        row('google_firestore_database', 'records', name='(default)', delete_protection_state='DELETE_PROTECTION_ENABLED',
            point_in_time_recovery_enablement='POINT_IN_TIME_RECOVERY_ENABLED'),
        row('google_storage_bucket', 'web'), row('google_workflows_workflow', 'withdrawal', source_contents=workflow_source()),
        row('google_compute_backend_service', 'api'), row('google_compute_region_network_endpoint_group', 'api'),
        row('google_compute_url_map', 'web'), row('google_compute_target_https_proxy', 'web'),
        row('google_storage_bucket_iam_member', 'web_public', member='allUsers'),
        service('api', api_env), service('coordinator', gpu | (PROVIDER if provider else {})),
        row('google_service_account', 'runtime', 'api'), row('google_service_account', 'runtime', 'coordinator'),
        row('google_service_account', 'workflow'),
        row('google_project_iam_member', 'records', 'api', role=f'projects/{PROJECT}/roles/qsbApiRecords', member=f'serviceAccount:{SA("api")}'),
        row('google_project_iam_member', 'records', 'coordinator', role=f'projects/{PROJECT}/roles/qsbCoordinatorRecords',
            member=f'serviceAccount:{SA("coordinator")}'),
        row('google_project_iam_member', 'start', 'api', role='roles/workflows.invoker', member=f'serviceAccount:{SA("api")}'),
        row('google_project_iam_member', 'operator', 'records user:op@example.org', role=f'projects/{PROJECT}/roles/qsbOperatorRecords',
            member='user:op@example.org'),
        row('google_cloud_run_v2_service_iam_member', 'coordinator_invoker', name='qsb-coordinator', role='roles/run.invoker',
            member=f'serviceAccount:{SA("workflow")}'),
    ]
    if provider:
        out.append(row('google_secret_manager_secret_iam_member', 'runpod_credential', 0, role='roles/secretmanager.secretAccessor',
                       secret_id=f'projects/{PROJECT}/secrets/qsb-runpod', member=f'serviceAccount:{SA("coordinator")}'))
        out.append(row('google_secret_manager_secret_iam_member', 'operator_runpod', 'user:op@example.org',
                       role='roles/secretmanager.secretAccessor', secret_id=f'projects/{PROJECT}/secrets/qsb-runpod',
                       member='user:op@example.org'))
    if miner:
        out.append(row('google_secret_manager_secret_iam_member', 'miner_credential', 0, role='roles/secretmanager.secretAccessor',
                       secret_id=f'projects/{PROJECT}/secrets/qsb-slipstream', member=f'serviceAccount:{SA("api")}'))
    if dispatcher:
        out += [service('webhooks', {}), row('google_service_account', 'runtime', 'webhooks'),
                row('google_service_account', 'scheduler', 0),
                row('google_project_iam_member', 'records', 'webhooks', role=f'projects/{PROJECT}/roles/qsbWebhookRecords',
                    member=f'serviceAccount:{SA("webhooks")}'),
                row('google_cloud_run_v2_service_iam_member', 'webhooks_invoker', 0, name='qsb-webhooks', role='roles/run.invoker',
                    member=f'serviceAccount:{SA("scheduler")}'),
                row('google_cloud_scheduler_job', 'webhooks', 0, retry_config=[{'retry_count': 0}],
                    http_target=[{'uri': 'u', 'oidc_token': [{'service_account_email': SA('scheduler')}], 'oauth_token': []}])]
    return out


def find(plan_rows, kind, name, index=None):
    return next(r for r in plan_rows if r['type'] == kind and r['name'] == name and r.get('index') == index)


def env(plan_rows, name):
    return find(plan_rows, 'google_cloud_run_v2_service', 'app', name)['values']['template'][0]['containers'][0]['env']


class Inventory(unittest.TestCase):
    def ok(self, plan_rows):
        check.validate(plan_rows, True)

    def refused(self, plan_rows, text):
        with self.assertRaises(ValueError) as caught:
            check.validate(plan_rows, True)
        self.assertIn(text, str(caught.exception))

    def test_reviewed_stacks_pass(self):
        for options in ({}, {'provider': True}, {'miner': True}, {'dispatcher': True},
                        {'provider': True, 'miner': True, 'dispatcher': True}):
            self.ok(rows(**options))

    def test_one_pipeline(self):
        plan = rows()
        plan.append(row('google_workflows_workflow', 'other', source_contents=workflow_source()))
        self.refused(plan, 'Expected only google_workflows_workflow')
        plan = rows()
        plan.append(service('api', {}) | {'index': 'worker'})
        self.refused(plan, 'One pipeline')
        self.refused(rows() + [row('google_sql_database_instance', 'x')], 'Unexpected application resource type')

    def test_workflow_retries_only_throttling(self):
        for changes, text in (({'retry': {'predicate': '${http.default_retry_predicate}', 'max_retries': 6}}, 'retry only HTTP 429'),
                              ({'retry': {'predicate': '${throttled}', 'max_retries': 50}}, 'retry only HTTP 429'),
                              ({'except': {'as': 'e', 'steps': [{'done': {'return': None}}]}}, 'WorkflowInterrupted')):
            plan = rows()
            find(plan, 'google_workflows_workflow', 'withdrawal')['values']['source_contents'] = workflow_source(**changes)
            self.refused(plan, text)
        plan = rows()
        source = json.loads(workflow_source())
        source['throttled']['steps'][0]['check']['switch'][0]['condition'] = '${e.code == 429 or e.code == 503}'
        find(plan, 'google_workflows_workflow', 'withdrawal')['values']['source_contents'] = json.dumps(source)
        self.refused(plan, 'retry only HTTP 429')
        find(plan, 'google_workflows_workflow', 'withdrawal')['values']['source_contents'] = None
        self.refused(plan, 'known at plan')

    def test_workflow_restarts_are_bounded_and_wait_for_the_failed_request(self):
        refusal = 'restarts are counted once each, and a continuation carries the count'
        order = 'a restart waits, then calls coordinateSearch'
        for edit, text in (
                (lambda s: s['coordinateSearch']['except']['steps'][0]['restartLimit']['switch'][0].update(
                    condition='${restarts < 30}'), 'restart a bounded number of times'),
                (lambda s: s['coordinateSearch']['except']['steps'].pop(), 'restart a bounded number of times'),
                (lambda s: s['init'].update(assign=[{'state': '${input}'}, {'restarts': 0}]), refusal),
                (lambda s: s['saveContinuation']['assign'][0]['continuation'].pop('restarts'), refusal),
                (lambda s: s['restartSearch']['assign'].pop(0), refusal),
                (lambda s: s['restartSearch']['assign'].pop(1), refusal),
                (lambda s: s['nextState']['assign'].append({'restarts': 0}), refusal),
                (lambda s: s['waitForCompute'].update(next='init'), refusal),
                (lambda s: s['init']['assign'].insert(0, {'input': {}}), refusal),
                (lambda s: s['nextState']['assign'].append({'state.afterConflict': False}), refusal),
                (lambda s: s['waitForCompute'].update({'for': {'value': 'restarts', 'in': [0], 'steps': []}}), 'no loop or parallel step'),
                (lambda s: s['saveContinuation']['assign'].append({'continuation.restarts': 0}), refusal),
                (lambda s: s['saveContinuation']['assign'][0]['continuation'].pop('providerUnavailableSince'),
                 'the start of a provider outage'),
                (lambda s: s['waitForCompute'].update(switch=[{'condition': True, 'assign': [{'restarts': 0}]}]), refusal),
                (lambda s: s['waitForCompute'].update(steps=[{'reset': {'assign': [{'restarts': 0}]}}]), refusal),
                (lambda s: s['coordinateSearch']['try'].update(result='restarts'), refusal),
                (lambda s: s['waitForCoordinator'].update(next='waitForCompute'), order),
                (lambda s: (s['finished'].clear(), s['finished'].update(assign=[{'x': 1}])), order),
                (lambda s: s['coordinateSearch']['try']['args'].update(body='${input}'), 'with the current state'),
                (lambda s: s['waitForCoordinator'].pop('call'), order),
                (lambda s: s['waitForCompute'].update(next='waitForCoordinator'), order),
                (lambda s: s['waitForCoordinator']['args'].update(seconds=389), "request timeout plus its handler budget"),
                (lambda s: s['waitForCoordinator']['args'].update(seconds='${state.waitSeconds}'),
                 "request timeout plus its handler budget")):
            plan = rows()
            find(plan, 'google_workflows_workflow', 'withdrawal')['values']['source_contents'] = workflow_source(edit)
            self.refused(plan, text)

    def test_nothing_runs_before_init(self):
        plan = rows()
        source = json.loads(workflow_source())
        source['main']['steps'].insert(0, {'reset': {'assign': [{'input.restarts': 0}]}})
        find(plan, 'google_workflows_workflow', 'withdrawal')['values']['source_contents'] = json.dumps(source)
        self.refused(plan, 'a restart waits, then calls coordinateSearch')

    def test_one_coordinator_call_and_one_continuation(self):
        def refused_with(edit, text):
            plan = rows()
            source = json.loads(workflow_source())
            edit(source['main']['steps'])
            find(plan, 'google_workflows_workflow', 'withdrawal')['values']['source_contents'] = json.dumps(source)
            self.refused(plan, text)

        second = {'call': 'http.post', 'args': {'url': check.COORDINATOR_URL, 'auth': {'type': 'OIDC'}, 'body': '${state}'}}
        refused_with(lambda steps: steps.insert(3, {'again': copy.deepcopy(second)}), 'exactly one coordinator call')
        refused_with(lambda steps: steps.insert(3, {'again': {'try': copy.deepcopy(second)}}), 'exactly one coordinator call')
        refused_with(lambda steps: steps.insert(3, {'again': {'assign': [{'x': '${http.post(sys.get_env("COORDINATOR_URL"))}'}]}}),
                     'no call inside an expression')
        refused_with(lambda steps: steps[5]['continueSearch']['args'].update(url='https://example.com/executions'),
                     'the only other HTTP call is continueSearch')
        refused_with(lambda steps: steps[5]['continueSearch']['args'].update(
            url=check.CONTINUATION_URL.replace('sys.get_env("GOOGLE_CLOUD_WORKFLOW_ID")', '"other"')),
            'the only other HTTP call is continueSearch')
        refused_with(lambda steps: steps.insert(3, {'extra': copy.deepcopy(CONTINUE_SEARCH)}), 'the only other HTTP call')
        refused_with(lambda steps: steps.insert(3, {'get': {'call': 'http.get', 'args': {'url': 'https://example.com'}}}),
                     'calls only http.post and sys.sleep')
        refused_with(lambda steps: steps.insert(3, {'run': {'call': 'googleapis.workflowexecutions.v1.projects.locations.workflows.executions.run',
                                                            'args': {}}}), 'calls only http.post and sys.sleep')

    def test_private_service_timing(self):
        for name, edit, text in (
                ('coordinator', lambda t, e: e.update(QSB_HANDLER_BUDGET_SECONDS='250'), 'server/handler-budgets.json coordinator'),
                ('coordinator', lambda t, e: t.update(timeout='120s'), 'QSB_REQUEST_TIMEOUT_SECONDS'),
                ('coordinator', lambda t, e: (t.update(timeout='120s'), e.update(QSB_REQUEST_TIMEOUT_SECONDS='120')), 'at least 60 seconds'),
                ('coordinator', lambda t, e: t['containers'][0]['resources'][0].update(cpu_idle=True), 'cpu_idle = false'),
                ('webhooks', lambda t, e: e.pop('QSB_HANDLER_BUDGET_SECONDS'), 'server/handler-budgets.json webhooks'),
                ('api', lambda t, e: e.update(QSB_HANDLER_BUDGET_SECONDS='90'), 'the API gets no request timeout or handler budget')):
            plan = rows(dispatcher=True)
            template = find(plan, 'google_cloud_run_v2_service', 'app', name)['values']['template'][0]
            values = {item['name']: item['value'] for item in template['containers'][0]['env']}
            edit(template, values)
            template['containers'][0]['env'] = [{'name': k, 'value': v, 'value_source': []} for k, v in values.items()]
            self.refused(plan, text)

    def test_private_services_stay_private(self):
        plan = rows()
        find(plan, 'google_cloud_run_v2_service', 'app', 'coordinator')['values']['ingress'] = 'INGRESS_TRAFFIC_ALL'
        self.refused(plan, 'qsb-coordinator must take ingress')
        plan = rows()
        find(plan, 'google_cloud_run_v2_service', 'app', 'coordinator')['values']['invoker_iam_disabled'] = True
        self.refused(plan, 'keeps it')
        plan = rows()
        find(plan, 'google_cloud_run_v2_service_iam_member', 'coordinator_invoker')['values']['member'] = 'allUsers'
        self.refused(plan, 'Only qsb-workflow may invoke qsb-coordinator')

    def test_invoker_grant_of_an_existing_service(self):
        # After the first apply the provider records the service's full resource name.
        plan = rows()
        grant = find(plan, 'google_cloud_run_v2_service_iam_member', 'coordinator_invoker')['values']
        grant['name'] = 'projects/qsb-app/locations/europe-west2/services/qsb-coordinator'
        self.ok(plan)
        grant['name'] = 'projects/qsb-app/locations/europe-west2/services/qsb-api'
        self.refused(plan, 'Only qsb-workflow may invoke qsb-coordinator')
        grant['name'] = 'projects/other/locations/europe-west2/services/qsb-coordinator'
        self.refused(plan, 'Only qsb-workflow may invoke qsb-coordinator')

    def test_concurrency_bounds(self):
        plan = rows()
        find(plan, 'google_cloud_run_v2_service', 'app', 'api')['values']['template'][0]['max_instance_request_concurrency'] = 80
        self.refused(plan, 'one request per instance')
        plan = rows()
        find(plan, 'google_cloud_run_v2_service', 'app', 'api')['values']['template'][0]['scaling'][0]['max_instance_count'] = 100
        self.refused(plan, 'at most 10 instances')

    def test_gpu_limits_come_from_gpu_spend(self):
        plan = rows()
        for item in env(plan, 'coordinator'):
            if item['name'] == 'MAX_JOB_USD':
                item['value'] = '1000'
        self.refused(plan, 'MAX_JOB_USD must be server/gpu-spend.json maxJobUsd')
        plan = rows()
        env(plan, 'api').append({'name': 'GPU_WORKERS_MAX', 'value': '30', 'value_source': []})
        self.refused(plan, 'Only the coordinator')

    def test_provider_bindings_together_and_coordinator_only(self):
        plan = rows(provider=True)
        env(plan, 'coordinator')[:] = [e for e in env(plan, 'coordinator') if e['name'] != 'QSB_GRINDER_COMMIT']
        self.refused(plan, 'together, or none')
        plan = rows(provider=True)
        env(plan, 'api').append({'name': 'RUNPOD_ENDPOINT_ID', 'value': 'abcdefghij1234', 'value_source': []})
        self.refused(plan, 'Only the coordinator')
        plan = rows(provider=True)
        next(e for e in env(plan, 'coordinator') if e['name'] == 'QSB_GRINDER_COMMIT')['value'] = '0' * 40
        self.refused(plan, 'QSB_GRINDER_COMMIT')
        plan = rows(provider=True)
        next(e for e in env(plan, 'coordinator') if e['name'] == 'QSB_GRINDER_IMAGE')['value'] = 'ghcr.io/x/y:latest'
        self.refused(plan, 'by digest')

    def test_secret_grants(self):
        plan = rows(provider=True)
        find(plan, 'google_secret_manager_secret_iam_member', 'runpod_credential', 0)['values']['member'] = f'serviceAccount:{SA("api")}'
        self.refused(plan, 'for the coordinator service account')
        plan = rows(provider=True)
        find(plan, 'google_secret_manager_secret_iam_member', 'runpod_credential', 0)['values']['role'] = 'roles/secretmanager.admin'
        self.refused(plan, 'secretAccessor only')
        plan = rows(provider=True)
        plan.remove(find(plan, 'google_secret_manager_secret_iam_member', 'runpod_credential', 0))
        self.refused(plan, 'exactly when its read grant exists')
        plan = rows(miner=True)
        find(plan, 'google_secret_manager_secret_iam_member', 'miner_credential', 0)['values']['secret_id'] = 'projects/qsb-app/secrets/qsb-runpod'
        self.refused(plan, 'must be on qsb-slipstream')
        plan = rows(miner=True)
        env(plan, 'coordinator').append({'name': 'SLIPSTREAM_SECRET', 'value': SLIPSTREAM, 'value_source': []})
        self.refused(plan, 'Only the API may receive the miner credential')
        plan = rows()
        plan.append(row('google_secret_manager_secret_iam_member', 'operator_runpod', 'user:op@example.org',
                        role='roles/secretmanager.secretAccessor', member='user:op@example.org'))
        self.refused(plan, 'only with a provider configured')
        plan = rows(provider=True)
        find(plan, 'google_secret_manager_secret_iam_member', 'operator_runpod', 'user:op@example.org')['values']['member'] = 'serviceAccount:x@y'
        self.refused(plan, 'users or groups')

    def test_project_grants_are_reviewed_roles_only(self):
        for role in ('roles/owner', 'roles/cloudkms.signer', 'roles/datastore.user', 'roles/secretmanager.secretAccessor'):
            plan = rows()
            find(plan, 'google_project_iam_member', 'start', 'api')['values']['role'] = role
            self.refused(plan, 'unreviewed role')
        plan = rows()
        find(plan, 'google_project_iam_member', 'records', 'coordinator')['values']['role'] = f'projects/{PROJECT}/roles/qsbApiRecords'
        self.refused(plan, 'through qsbCoordinatorRecords only')
        plan = rows()
        find(plan, 'google_project_iam_member', 'start', 'api')['values']['member'] = 'allUsers'
        self.refused(plan, 'No public project grant')

    def test_service_fee_key_only_on_api(self):
        plan = rows()
        env(plan, 'api').append({'name': 'QSB_SERVICE_FEE_PUBLIC_KEY', 'value': 'k', 'value_source': []})
        self.ok(plan)
        env(plan, 'coordinator').append({'name': 'QSB_SERVICE_FEE_PUBLIC_KEY', 'value': 'k', 'value_source': []})
        self.refused(plan, 'Only the API may receive the service fee key')

    def test_dispatcher_all_or_nothing(self):
        plan = rows(dispatcher=True)
        env(plan, 'webhooks').append({'name': 'QSB_MAINNET_ENABLED', 'value': 'true', 'value_source': []})
        self.refused(plan, 'gets only the records')
        plan = rows(dispatcher=True)
        plan.remove(find(plan, 'google_cloud_scheduler_job', 'webhooks', 0))
        self.refused(plan, 'only with the dispatcher')
        plan = rows(dispatcher=True)
        find(plan, 'google_cloud_scheduler_job', 'webhooks', 0)['values']['retry_config'] = [{'retry_count': 3}]
        self.refused(plan, 'no retry')
        plan = rows()
        plan.append(row('google_cloud_scheduler_job', 'webhooks', 0))
        self.refused(plan, 'only with the dispatcher')

    def test_database_protection(self):
        plan = rows()
        find(plan, 'google_firestore_database', 'records')['values']['delete_protection_state'] = 'DELETE_PROTECTION_DISABLED'
        self.refused(plan, 'delete protection and PITR')

    def test_environment_must_be_known(self):
        plan = rows()
        find(plan, 'google_cloud_run_v2_service', 'app', 'api')['values']['template'][0]['containers'][0]['env'] = None
        self.refused(plan, 'known at plan')
        plan = rows()
        env(plan, 'api').append({'name': 'X', 'value': None, 'value_source': [{'secret_key_ref': [{}]}]})
        self.refused(plan, 'plain values only')


class FrontendKeys(unittest.TestCase):
    def change(self, address, actions, before=None, after=None):
        return {'address': address, 'type': 'google_storage_bucket_object', 'mode': 'managed',
                'change': {'actions': actions, 'before': before and {'name': before}, 'after': after and {'name': after}}}

    def test_in_place_replacement_delete_first_is_allowed(self):
        check.frontend_key_rules([self.change('google_storage_bucket_object.index', ['delete', 'create'], 'index.html', 'index.html')])

    def test_create_before_destroy_replacement_is_refused(self):
        with self.assertRaises(ValueError):
            check.frontend_key_rules([self.change('google_storage_bucket_object.static["favicon.svg"]', ['create', 'delete'],
                                                  'favicon.svg', 'favicon.svg')])

    def test_one_name_moving_address_is_refused(self):
        with self.assertRaises(ValueError):
            check.frontend_key_rules([self.change('google_storage_bucket_object.static["a.js"]', ['create'], after='a.js'),
                                      self.change('google_storage_bucket_object.assets["a.js"]', ['delete'], before='a.js')])


class Source(unittest.TestCase):
    """The source rules, run against a copy of terraform/ with one edit."""

    def edited(self, name, old, new):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for path in TERRAFORM.glob('*.tf'):
                shutil.copy(path, root / path.name)
            shutil.copytree(TERRAFORM / 'policies', root / 'policies')
            text = (root / name).read_text()
            self.assertTrue(old in text, f"edit target missing in {name}: {old}")
            (root / name).write_text(text.replace(old, new, 1))
            check.static_rules(root)
            check.frontend_order_rules(root)

    def refused(self, name, old, new, text):
        with self.assertRaises(ValueError) as caught:
            self.edited(name, old, new)
        self.assertIn(text, str(caught.exception))

    def test_current_source_passes(self):
        check.static_rules(TERRAFORM)
        check.frontend_order_rules(TERRAFORM)

    def test_secret_values_and_grants(self):
        self.refused('data.tf', 'data "google_kms_crypto_key" "service_fee"', 'data "google_secret_manager_secret_version" "x" {}\ndata "google_kms_crypto_key" "service_fee"', 'is not reviewed')
        self.refused('compute.tf', 'member    = google_service_account.runtime["coordinator"].member',
                     'member    = google_service_account.runtime["api"].member', 'runpod_credential must grant')
        self.refused('operator.tf', 'member    = each.value', 'member    = "user:x@example.org"', 'operator_runpod must grant')
        self.refused('web.tf', 'locals {', 'locals {\n  leak = var.runpod_api_key_secret', 'may feed only')
        self.refused('data.tf', 'resource "terraform_data" "deploy_settings" {',
                     'resource "terraform_data" "deploy_settings" {\n  triggers_replace = var.runpod_api_key_secret', 'may feed only')
        self.refused('data.tf', 'slipstream_secret                  = var.slipstream_secret', 'slipstream_secret                  = var.runpod_api_key_secret',
                     'may feed only')
        self.refused('compute.tf', 'resource "google_project_iam_member" "records"',
                     'resource "google_secret_manager_secret_iam_member" "extra" {}\nresource "google_project_iam_member" "records"',
                     'not reviewed')
        self.refused('compute.tf', 'resource "google_project_iam_member" "records"',
                     'resource "google_project_iam_binding" "x" {}\nresource "google_project_iam_member" "records"', 'not reviewed')

    def test_no_kms_signer(self):
        self.refused('compute.tf', 'role     = "roles/workflows.invoker"', 'role     = "roles/cloudkms.signer"', 'Cloud KMS roles')
        self.refused('data.tf', 'data "google_kms_crypto_key" "service_fee"',
                     'resource "google_kms_crypto_key_iam_member" "x" {}\ndata "google_kms_crypto_key" "service_fee"', 'not reviewed')

    def test_public_members_only_on_the_web_bucket(self):
        self.refused('workflow.tf', 'member   = google_service_account.workflow.member', 'member   = "allUsers"', 'public')

    def test_unreviewed_inputs(self):
        self.refused('data.tf', 'locals {', 'locals {\n  x = file("/etc/passwd")', 'unreviewed input')
        self.refused('data.tf', 'data "google_iam_role" "records"', 'data "google_iam_role" "other"', 'not reviewed')
        self.refused('compute.tf', 'location            = var.region', 'location            = "us-central1"', 'everything stays in var.region')
        self.refused('data.tf', 'locals {', 'module "x" {\n  source = "./x"\n}\nlocals {', 'modules')

    def test_invokers_and_schedule(self):
        self.refused('workflow.tf', 'member   = google_service_account.workflow.member', 'member   = google_service_account.runtime["api"].member',
                     'only the workflow service account may invoke qsb-coordinator')
        self.refused('webhooks.tf', 'retry_count = 0\n  }\n  http_target {', 'retry_count = 0\n  }\n  http_target {\n    body = "e30="',
                     'webhook schedule')

    def test_upload_order(self):
        order = 'depends_on     = [terraform_data.release, google_storage_bucket_object.assets, google_storage_bucket_object.static]'
        self.refused('web.tf', order, 'depends_on     = [terraform_data.release]', 'after every asset')
        self.refused('web.tf', order, 'depends_on     = [terraform_data.release, google_storage_bucket_object.assets]', 'every other built file')
        self.refused('web.tf', order, 'depends_on     = [terraform_data.release, google_storage_bucket_object.static]', 'after every asset')
        self.refused('web.tf', 'cache_control  = "no-cache,max-age=0,must-revalidate"\n  depends_on     = [terraform_data.release]\n}',
                     'cache_control  = "no-cache,max-age=0,must-revalidate"\n  depends_on     = [terraform_data.release]\n  lifecycle { create_before_destroy = true }\n}',
                     'delete the upload')


def plan_file(plan_rows, prior=True, region='europe-west2', actions=('update',)):
    resources = [dict(r, values=dict(r['values'], **({'location': region} if r['type'] == 'google_cloud_run_v2_service' else {})))
                 for r in plan_rows]
    for r in resources:
        if r['type'] == 'google_service_account':
            r['values'].setdefault('account_id', f'qsb-{r.get("index") or r["name"]}')
    return {'variables': {'region': {'value': 'europe-west2'}, 'project': {'value': PROJECT}}, 'planned_values': {'root_module': {'resources': resources}},
            'prior_state': {'values': {'root_module': {'resources': resources if prior else []}}},
            'resource_changes': [{'address': r['address'], 'type': r['type'], 'mode': 'managed', 'change': {'actions': list(actions)}}
                                 for r in resources]}


class Deploy(unittest.TestCase):
    def run_check(self, plan, *flags):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d, 'plan.json')
            path.write_text(json.dumps(plan))
            return subprocess.run([sys.executable, str(SCRIPT), str(path), *flags], capture_output=True, text=True)

    def test_deploy_plan_passes(self):
        out = self.run_check(plan_file(rows(provider=True)), '--deploy')
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(json.loads(out.stdout)['deployChecks'], 'passed')

    def test_empty_state_needs_first_apply_and_then_only_creates(self):
        out = self.run_check(plan_file(rows(), prior=False), '--deploy')
        self.assertIn('--first-apply', out.stderr)
        out = self.run_check(plan_file(rows(), prior=False), '--deploy', '--first-apply')
        self.assertIn('create-only', out.stderr)
        out = self.run_check(plan_file(rows(), prior=False, actions=('create',)), '--deploy', '--first-apply')
        self.assertEqual(out.returncode, 0, out.stderr)

    def test_other_region_is_refused(self):
        out = self.run_check(plan_file(rows(), region='us-central1'), '--deploy')
        self.assertIn('not europe-west2', out.stderr)
        plan = plan_file(rows())
        plan['variables']['region']['value'] = 'europe-west1'
        self.assertIn('QSB runs only in europe-west2', self.run_check(plan, '--deploy').stderr)

    def test_existing_regional_resource_reports_its_region_url(self):
        url = 'https://www.googleapis.com/compute/v1/projects/qsb-app/regions/'
        out = self.run_check(plan_file(rows(), region=url + 'europe-west2'), '--deploy')
        self.assertEqual(out.returncode, 0, out.stderr)
        out = self.run_check(plan_file(rows(), region=url + 'us-central1'), '--deploy')
        self.assertIn('not europe-west2', out.stderr)
        out = self.run_check(plan_file(rows(), region='https://www.googleapis.com/compute/v1/projects/other/regions/europe-west2'), '--deploy')
        self.assertIn('not europe-west2', out.stderr)

    def test_drift_is_refused(self):
        plan = plan_file(rows())
        plan['resource_drift'] = [{'address': 'google_storage_bucket.web', 'mode': 'managed', 'change': {'actions': ['delete']}}]
        self.assertIn('were not found', self.run_check(plan, '--deploy').stderr)

    def test_flags_need_a_saved_plan(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d, 'test.jsonl')
            path.write_text('{"type": "version"}\n{"type": "test_summary", "test_summary": {"status": "pass"}}\n')
            out = subprocess.run([sys.executable, str(SCRIPT), str(path), '--deploy'], capture_output=True, text=True)
        self.assertIn('saved plan', out.stderr)


if __name__ == '__main__':
    unittest.main()
