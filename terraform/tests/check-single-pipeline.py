#!/usr/bin/env python3
"""Check root application resource inventory without reading credentials.

No argument checks declarations; a JSON plan from `terraform show -json` checks expanded planned resources,
including nested modules. Terraform test -json -verbose JSONL checks the baseline and configured mock plans.
Bootstrap (ops/github-gcp) is separate. Every mode first checks the source rules: secret access, the Cloud KMS
read, IAM grants, the webhook schedule and the frontend upload order. Every plan is refused if it creates and
deletes one frontend object name at different addresses, or replaces one create-before-destroy.

For a real deployment plan add --deploy: the region must be europe-west2, every service and service account must
be qsb-*, and the state must hold resources unless --first-apply is also given, which then allows creates only.
"""
import base64
import json
from pathlib import Path
import re
import sys
from collections import Counter

ALLOWED = {
    'terraform_data', 'google_project_service', 'google_firestore_database', 'google_firestore_field',
    'google_firestore_index', 'google_service_account', 'google_project_iam_member',
    'google_secret_manager_secret_iam_member', 'google_cloud_run_v2_service', 'google_cloud_run_v2_service_iam_member',
    'google_workflows_workflow', 'google_monitoring_alert_policy', 'google_logging_metric',
    'google_cloud_scheduler_job', 'google_storage_bucket', 'google_storage_bucket_iam_member',
    'google_storage_bucket_object', 'google_compute_backend_bucket', 'google_compute_region_network_endpoint_group',
    'google_compute_backend_service', 'google_compute_url_map', 'google_compute_managed_ssl_certificate',
    'google_compute_ssl_policy', 'google_compute_target_https_proxy', 'google_compute_global_address',
    'google_compute_global_forwarding_rule', 'google_dns_record_set', 'google_compute_security_policy',
}
EXPECTED = {
    'google_firestore_database': {'records'},
    'google_storage_bucket': {'web'},
    'google_workflows_workflow': {'withdrawal'},
    'google_compute_backend_service': {'api'},
    'google_compute_region_network_endpoint_group': {'api'},
    'google_compute_url_map': {'web'},
    'google_compute_target_https_proxy': {'web'},
    'google_storage_bucket_iam_member': {'web_public'},
}
# Data sources the stack reads; anything else (a secret version, say) is unreviewed input.
DATA_SOURCES = {
    'google_artifact_registry_docker_image': {'app'}, 'google_artifact_registry_repository': {'app'},
    'google_iam_role': {'records'}, 'google_secret_manager_secret': {'runpod', 'slipstream'},
    'google_kms_crypto_key': {'service_fee'}, 'google_kms_crypto_key_version': {'service_fee'},
    'google_kms_crypto_key_iam_policy': {'service_fee'}, 'google_dns_managed_zone': {'app'},
}
REPOSITORY = Path(__file__).resolve().parents[2]
ROLES = json.loads((REPOSITORY / 'terraform/policies/roles.json').read_text())
GPU_SPEND = json.loads((REPOSITORY / 'server/gpu-spend.json').read_text())
IDENTIFIERS = json.loads((REPOSITORY / 'server/grinder-identifiers.json').read_text())
ENDPOINT_ID = re.compile(IDENTIFIERS['endpointIdPattern'])
GRINDER_IMAGE = re.compile(IDENTIFIERS['grinderImagePattern'])
PQB_COMMIT = json.loads((REPOSITORY / 'src/pqb-core/provenance.json').read_text())['commit']
# Each service's records role (policies/roles.json).
RECORDS_ROLES = {'api': 'qsbApiRecords', 'coordinator': 'qsbCoordinatorRecords', 'webhooks': 'qsbWebhookRecords'}
SERVICE_INGRESS = {'api': 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER', 'coordinator': 'INGRESS_TRAFFIC_INTERNAL_ONLY',
                   'webhooks': 'INGRESS_TRAFFIC_INTERNAL_ONLY'}
# Who may invoke each private service: the service account of its one caller.
INVOKERS = {'coordinator_invoker': ('coordinator', 'workflow'), 'webhooks_invoker': ('webhooks', 'scheduler')}
# A private service's request timeout and handler budget (terraform/compute.tf, server/handler-budgets.json); the API gets neither.
TIMING_ENV = {'QSB_REQUEST_TIMEOUT_SECONDS', 'QSB_HANDLER_BUDGET_SECONDS'}
HANDLER_BUDGETS = json.loads((REPOSITORY / 'server/handler-budgets.json').read_text())
# The least the request timeout exceeds the handler budget by (server/cloud-run.ts MIN_QUEUE_WAIT_MS reads it too).
MIN_QUEUE_WAIT_SECONDS = HANDLER_BUDGETS['minQueueWaitSeconds']
RECORDS_ENV = {'GOOGLE_CLOUD_PROJECT', 'FIRESTORE_DATABASE', 'RECORDS_COLLECTION', 'QSB_SERVICE'} | TIMING_ENV
COORDINATOR_URL = '${sys.get_env("COORDINATOR_URL")}'
# A new execution of this workflow: the project, location and workflow ID are the running execution's own.
CONTINUATION_URL = ('${"https://workflowexecutions.googleapis.com/v1/projects/" + sys.get_env("GOOGLE_CLOUD_PROJECT_ID")'
                    ' + "/locations/" + sys.get_env("GOOGLE_CLOUD_LOCATION") + "/workflows/"'
                    ' + sys.get_env("GOOGLE_CLOUD_WORKFLOW_ID") + "/executions"}')
# An HTTP or connector function called in an expression.
INLINE_CALL = re.compile(r'\b(?:http|googleapis)\s*\.[\w.\s]*\(')
# What the coordinator alone receives when a GPU provider is configured (terraform/compute.tf): all four or none.
PROVIDER_ENV = {'RUNPOD_ENDPOINT_ID', 'RUNPOD_API_KEY_SECRET', 'QSB_GRINDER_IMAGE', 'QSB_GRINDER_COMMIT'}
GPU_ENV = {'GPU_WORKERS_MAX': 'workersMax', 'GPU_WORKERS_MIN': 'workersMin', 'GPU_EXECUTION_TIMEOUT_MS': 'executionTimeoutMs',
           'GPU_MAX_IDLE_SECONDS': 'maxIdleSeconds', 'GPU_MAX_INIT_SECONDS': 'maxInitSeconds', 'MAX_JOB_USD': 'maxJobUsd',
           'MIN_USD_PER_GPU_HOUR': 'minUsdPerGpuHour'}
# The secrets an application service may read, each by one service only, plus the operators' Runpod read.
CREDENTIALS = {
    'miner_credential': {'service': 'api', 'secret': 'qsb-slipstream', 'variable': 'slipstream_secret', 'env': 'SLIPSTREAM_SECRET'},
    'runpod_credential': {'service': 'coordinator', 'secret': 'qsb-runpod', 'variable': 'runpod_api_key_secret',
                          'env': 'RUNPOD_API_KEY_SECRET'},
}
SECRET_GRANTS = set(CREDENTIALS) | {'operator_runpod'}
# The one place outside the coordinator's environment and its grants that reads the Runpod secret (terraform/data.tf).
RUNPOD_BINDINGS = ('runpod_bindings = compact([var.runpod_endpoint_id, var.runpod_api_key_secret, var.grinder_image, '
                   'var.grinder_commit])')
# Where file-reading functions may read: build artifacts, the build manifest override, the reviewed roles, the GPU
# spend constants, the pinned grinder commit and its search contract.
FILE_INPUTS = re.compile(r'(?:"\$\{local\.artifacts\}/|var\.build_manifest_path\)|"\$\{path\.module\}/policies/roles\.json"'
                         r'|"\$\{path\.module\}/\.\./server/gpu-spend\.json"'
                         r'|"\$\{path\.module\}/\.\./server/handler-budgets\.json"'
                         r'|"\$\{path\.module\}/\.\./server/grinder-identifiers\.json"'
                         r'|"\$\{path\.module\}/\.\./src/pqb-core/provenance\.json"'
                         r'|"\$\{path\.module\}/\.\./contracts/pqb-grinder-v1\.json")')
# The withdrawal workflow retries only an HTTP 429 from Cloud Run, which refused the call before the coordinator
# ran. After any other error the coordinator may have run: at most MAX_RESTARTS new ticks, each after a wait of at
# least Cloud Run's request timeout plus the handler's budget and told to send no new paid work, then WorkflowInterrupted.
THROTTLED = [{'check': {'switch': [{'condition': '${"code" in e and e.code == 429}', 'return': True}]}},
             {'otherwise': {'return': False}}]
MAX_RESTARTS = 3
OPERATOR_FAILURE = {'as': 'failure', 'steps': [
    {'restartLimit': {'switch': [{'condition': '${restarts < %d}' % MAX_RESTARTS, 'next': 'restartSearch'}]}},
    {'needsOperatorAttention': {'raise': {
        'code': 'WorkflowInterrupted', 'message': 'Reconcile durable intents and provider IDs before retrying paid work.'}}}]}
RESTART_COUNT = {'restarts': '${default(map.get(input, "restarts"), 0)}'}
RESTART_SEARCH = {'assign': [{'restarts': '${restarts + 1}'}, {'state.afterConflict': True}]}
# The organisation's one region for QSB infrastructure and data.
STACK_REGION = 'europe-west2'
PUBLIC_MEMBERS = re.compile(r'^(allUsers|allAuthenticatedUsers|domain:.*|principalSet:.*)$')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def as_list(value):
    return [value] if isinstance(value, str) else list(value or [])


def blocks(text, kinds=('resource', 'data', 'variable')):
    """(kind, type, name, start, end) of each top-level block, by brace matching."""
    pattern = r'^\s*(resource|data)\s+"([^"]+)"\s+"([^"]+)"\s*\{|^\s*(variable)\s+"([^"]+)"\s*\{'
    for match in re.finditer(pattern, text, re.M):
        depth, end = 1, match.end()
        while depth and end < len(text):
            depth += {'{': 1, '}': -1}.get(text[end], 0)
            end += 1
        kind = match.group(1) or match.group(4)
        if kind in kinds:
            yield kind, match.group(2) or 'variable', match.group(3) or match.group(5), match.start(), end


def sources(root):
    require(not list(root.glob('*.tf.json')), 'JSON Terraform files are not reviewed by this check')
    return [(path, path.read_text()) for path in sorted(root.glob('*.tf'))]


def static_rules(root):
    """Source rules. Unlike plan values, source is never unknown, so these hold on every plan. They are a review aid
    against ordinary mistakes, not a sandbox: deliberately assembled strings can evade any source scan."""
    for path, text in sources(root):
        found = list(blocks(text))
        inside = lambda pos: next(((k, t, n) for k, t, n, s, e in found if s <= pos < e), None)
        require(not re.search(r'^\s*module\s+"', text, re.M), f'{path.name}: modules are not reviewed by this check')
        require('templatefile(' not in text, f'{path.name}: templatefile() is not reviewed by this check')
        for match in re.finditer(r'\bfile[a-z0-9]*\(', text):
            require(FILE_INPUTS.match(text, match.end()), f'{path.name}: {match.group(0)} reads an unreviewed input')
        for kind, kind_type, name, _, _ in found:
            if kind == 'data':
                require(name in DATA_SOURCES.get(kind_type, set()), f'{path.name}: data source {kind_type}.{name} is not reviewed')
            if kind == 'resource':
                require(kind_type in ALLOWED, f'{path.name}: resource type {kind_type} is not reviewed')
        # No runtime key material: nothing creates or grants anything in Cloud KMS, and no role names it.
        require(not re.search(r'resource\s+"google_kms_', text), f'{path.name}: Terraform must not manage Cloud KMS')
        for match in re.finditer(r'roles/cloudkms\.', text):
            require(inside(match.start()) == ('data', 'google_kms_crypto_key_iam_policy', 'service_fee'),
                    f'{path.name}: Cloud KMS roles appear only in the fee key policy check')
        for match in re.finditer(r'"(allUsers|allAuthenticatedUsers)"', text):
            require(inside(match.start()) == ('resource', 'google_storage_bucket_iam_member', 'web_public'),
                    f'{path.name}: only the web bucket\'s objects are public')
        # Secret Manager: only the reviewed grants, and never a secret's value.
        require('secret_manager_secret_version' not in text, f'{path.name}: Terraform must never read a secret version')
        for match in re.finditer(r'google_secret_manager_secret_iam_[a-z]+"\s+"([^"]+)"', text):
            require(match.group(1) in SECRET_GRANTS, f'{path.name}: secret grant {match.group(1)} is not reviewed')
        require(not re.search(r'resource\s+"google_(secret_manager_secret_iam_(binding|policy)|project_iam_(binding|policy)'
                              r'|cloud_run_v2_service_iam_(binding|policy))"', text),
                f'{path.name}: authoritative IAM resources are not reviewed; use *_iam_member')
        for match in re.finditer(r'local\.runpod_bindings', text):
            require(text[:match.start()].endswith('length(') and text[match.end():].startswith(')'),
                    f'{path.name}: local.runpod_bindings may only be counted')
        for name, credential in CREDENTIALS.items():
            for match in re.finditer(r'var\.' + credential['variable'] + r'\b', text):
                where = inside(match.start())
                line = text[text.rfind('\n', 0, match.start()) + 1:text.find('\n', match.start())]
                require(where in (('variable', 'variable', credential['variable']),
                                  ('data', 'google_secret_manager_secret', credential['secret'].removeprefix('qsb-')))
                        # The record of applied settings holds the secret's name, as a setting of that name.
                        or (where == ('resource', 'terraform_data', 'deploy_settings')
                            and re.fullmatch(r'\s*%s\s*=\s*var\.%s' % ((credential['variable'],) * 2), line))
                        or re.search(r'%s = "projects/\$\{var\.project\}/secrets/\$\{var\.%s\}/versions/latest"'
                                     % (credential['env'], credential['variable']), re.sub(r' +', ' ', line))
                        or re.search(r'var\.%s == ""' % credential['variable'], line)
                        or (name == 'runpod_credential' and RUNPOD_BINDINGS in re.sub(r' +', ' ', line)),
                        f'{path.name}: var.{credential["variable"]} may feed only its secret, its grant and the '
                        f'{credential["service"]} environment')
            if re.search(r'\b%s\b' % credential['env'], text):
                require(path.name == 'compute.tf', f'{path.name}: only compute.tf may set {credential["env"]}')
        # Each reviewed grant's member is its own service account.
        for kind, kind_type, name, start, end in found:
            body = text[start:end]
            if kind_type == 'google_secret_manager_secret_iam_member' and name in CREDENTIALS:
                credential = CREDENTIALS[name]
                require(re.search(r'^\s*member\s*=\s*google_service_account\.runtime\["%s"\]\.member\s*$' % credential['service'], body, re.M)
                        and re.search(r'^\s*role\s*=\s*"roles/secretmanager\.secretAccessor"\s*$', body, re.M)
                        and re.search(r'^\s*secret_id\s*=\s*data\.google_secret_manager_secret\.%s\[0\]\.id\s*$'
                                      % credential['secret'].removeprefix('qsb-'), body, re.M),
                        f'{path.name}: {name} must grant secretAccessor on {credential["secret"]} to the '
                        f'{credential["service"]} service account only')
            if kind_type == 'google_secret_manager_secret_iam_member' and name == 'operator_runpod':
                require(re.search(r'^\s*member\s*=\s*each\.value\s*$', body, re.M)
                        and re.search(r'for_each\s*=\s*local\.compute \? var\.operator_members : toset\(\[\]\)', body)
                        and 'secretAccessor' in body,
                        f'{path.name}: operator_runpod must grant secretAccessor to the operators only')
            if kind_type == 'google_cloud_run_v2_service_iam_member':
                require(name in INVOKERS, f'{path.name}: Cloud Run grant {name} is not reviewed')
                service, caller = INVOKERS[name]
                member = 'google_service_account.workflow.member' if caller == 'workflow' else 'google_service_account.scheduler[0].member'
                require(re.search(r'^\s*member\s*=\s*%s\s*$' % re.escape(member), body, re.M)
                        and re.search(r'^\s*name\s*=\s*google_cloud_run_v2_service\.app\["%s"\]\.name\s*$' % service, body, re.M)
                        and re.search(r'^\s*role\s*=\s*"roles/run\.invoker"\s*$', body, re.M),
                        f'{path.name}: only the {caller} service account may invoke qsb-{service}')
            if kind_type == 'google_cloud_scheduler_job':
                require(re.search(r'uri\s*=\s*google_cloud_run_v2_service\.app\["webhooks"\]\.uri', body)
                        and re.search(r'service_account_email\s*=\s*google_service_account\.scheduler\[0\]\.email', body)
                        and 'oauth_token' not in body
                        and re.findall(r'\bbody\s*=\s*(.+)', body) == ['base64encode("{}")'],
                        f'{path.name}: the webhook schedule must call the dispatcher with an empty JSON object, as the scheduler service account')
            # A per-resource region or location other than the stack's would place it elsewhere.
            if kind in ('resource', 'data'):
                for match in re.finditer(r'^\s*(region|location|location_id)\s*=\s*(.+?)\s*$', body, re.M):
                    require(match.group(2) in ('var.region', 'upper(var.region)'),
                            f'{path.name}: {kind_type}.{name} sets its own {match.group(1)}; everything stays in var.region')


def frontend_order_rules(root):
    """The upload order that keeps the served index.html naming only objects that exist (see terraform/web.tf)."""
    objects = {}
    for _, text in sources(root):
        objects.update({n: text[s:e] for k, t, n, s, e in blocks(text, ('resource',)) if t == 'google_storage_bucket_object'})
    require(set(objects) == {'assets', 'static', 'index'},
            'the frontend is uploaded as google_storage_bucket_object.assets, .static and .index only')
    cbd = lambda body: re.search(r'\blifecycle\s*\{[^}]*\bcreate_before_destroy\s*=\s*true\b', body)
    require(re.search(r'\bfor_each\s*=\s*local\.frontend_assets\b', objects['assets']) and cbd(objects['assets']),
            'google_storage_bucket_object.assets holds the content-hashed assets, create_before_destroy')
    require(re.search(r'\bfor_each\s*=\s*local\.frontend_static\b', objects['static']) and not cbd(objects['static'])
            and not cbd(objects['index']),
            'objects whose name outlives their content are replaced delete-first: create_before_destroy would delete the upload')
    require(re.search(r'\bname\s*=\s*"index\.html"', objects['index'])
            and re.search(r'\bdepends_on\s*=\s*\[[^\]]*\bgoogle_storage_bucket_object\.assets\b', objects['index'])
            and re.search(r'\bdepends_on\s*=\s*\[[^\]]*\bgoogle_storage_bucket_object\.static\b', objects['index']),
            'google_storage_bucket_object.index must upload index.html after every asset and every other built file')


def frontend_key_rules(changes):
    """No plan may create a frontend object name at one address and delete it at another (it would be missing for
    part of the apply, or deleted after its upload), nor replace one create-before-destroy (the delete of the old
    object removes the new one, as they share a name)."""
    created, deleted = Counter(), Counter()
    for row in changes:
        if row.get('type') != 'google_storage_bucket_object' or row.get('mode', 'managed') != 'managed':
            continue
        change = row.get('change', {})
        actions = change.get('actions', [])
        require(actions != ['create', 'delete'], f"{row.get('address')} must not be replaced create-before-destroy")
        if actions == ['delete', 'create']:
            continue
        if 'create' in actions:
            created[(change.get('after') or {}).get('name')] += 1
        if 'delete' in actions:
            deleted[(change.get('before') or {}).get('name')] += 1
    both = sorted(str(name) for name in set(created) & set(deleted))
    require(not both, f'the plan both creates and deletes frontend object(s) {both} at different addresses')


def workflow_rules(rows):
    workflow = next(r for r in rows if r['type'] == 'google_workflows_workflow')
    source = workflow.get('values', {}).get('source_contents')
    require(isinstance(source, str), 'the withdrawal workflow definition must be known at plan')
    definition = json.loads(source)
    steps = definition.get('main', {}).get('steps', [])
    calls, expressions, assignments, results = [], [], [], []

    def walk(node):
        if isinstance(node, dict):
            require(not {'for', 'parallel'} & set(node), 'the workflow has no loop or parallel step')
            if 'call' in node:
                calls.append(node)
            results.append(node.get('result'))
            for entry in node.get('assign', []):
                assignments.extend(entry.items())
            for key, value in node.items():
                (expressions.append(value) if key != 'call' and isinstance(value, str) else walk(value))
        elif isinstance(node, list):
            for value in node:
                (expressions.append(value) if isinstance(value, str) else walk(value))

    walk(definition)
    # Every call is a step: no HTTP or connector call hides in an expression.
    require(not any(INLINE_CALL.search(text) for text in expressions), 'the workflow makes no call inside an expression')
    require(all(c['call'] in ('http.post', 'sys.sleep') for c in calls), 'the workflow calls only http.post and sys.sleep')
    posts = [c for c in calls if c['call'] == 'http.post']
    coordinator = [c for c in posts if (c.get('args') or {}).get('url') == COORDINATOR_URL]
    require(len(coordinator) == 1 and not any('COORDINATOR_URL' in text for text in expressions if text != COORDINATOR_URL)
            and sum(text == COORDINATOR_URL for text in expressions) == 1,
            'exactly one coordinator call, coordinateSearch')
    others = [c for c in posts if c not in coordinator]
    require(len(others) == 1 and set(others[0]) == {'call', 'args', 'next'}
            and others[0].get('args') == {'url': CONTINUATION_URL, 'auth': {'type': 'OAuth2'},
                                          'body': {'argument': '${json.encode_to_string(continuation)}'}},
            "the only other HTTP call is continueSearch, a new execution of this workflow through the Workflows executions API")
    continuation = next((step['continueSearch'] for step in steps if 'continueSearch' in step), None)
    require(continuation is others[0], 'the continuation is the continueSearch step')
    task = next((step['coordinateSearch'] for step in steps if 'coordinateSearch' in step), None)
    require(isinstance(task, dict) and (task.get('try') or {}) is coordinator[0], 'the coordinator call is the coordinateSearch step')
    retry = task.get('retry') or {}
    require(retry.get('predicate') == '${throttled}' and type(retry.get('max_retries')) is int
            and 1 <= retry['max_retries'] <= 10 and definition.get('throttled', {}).get('steps') == THROTTLED,
            'coordinateSearch must retry only HTTP 429, a bounded number of times')
    require(task.get('except') == OPERATOR_FAILURE,
            'Every other coordinateSearch error must restart a bounded number of times, then fail the execution with '
            'WorkflowInterrupted')
    named = {name: body for step in steps for name, body in step.items()}
    wait = named.get('waitForCoordinator') or {}
    require(named.get('init') == {'assign': [{'state': '${input}'}, RESTART_COUNT]} and named.get('restartSearch') == RESTART_SEARCH
            and named.get('nextState') == {'assign': [{'state': '${response.body}'}]}
            and named.get('saveContinuation', {}).get('assign', [{}])[0].get('continuation', {}).get('restarts') == '${restarts}'
            and sum(name.startswith('restarts') for name, _ in assignments) == 2
            and [name for name, _ in assignments if name.startswith('continuation')] == ['continuation']
            and not {'restarts', 'state', 'continuation'} & set(results) and 'init' not in expressions,
            'restarts are counted once each, and a continuation carries the count')
    require(named['saveContinuation']['assign'][0]['continuation'].get('providerUnavailableSince')
            == '${map.get(state, "providerUnavailableSince")}',
            'a continuation carries the start of a provider outage, so it ends on time')
    names = [name for step in steps for name in step]
    require(names[0] == 'init' and names[-3:] == ['finished', 'restartSearch', 'waitForCoordinator']
            and named['finished'] == {'return': '${state.done}'}
            and expressions.count('restartSearch') == 1 and 'waitForCoordinator' not in expressions
            and set(wait) == {'call', 'args', 'next'} and wait['call'] == 'sys.sleep' and wait['next'] == 'coordinateSearch',
            'a restart waits, then calls coordinateSearch, and nothing else leads to it')
    coordinator_service = next((r['values'] for r in rows if r['type'] == 'google_cloud_run_v2_service'
                                and r.get('index') == 'coordinator'), {})
    longest_request = int(coordinator_service['template'][0]['timeout'].rstrip('s')) + HANDLER_BUDGETS['coordinator']
    require(type(wait['args'].get('seconds')) is int and wait['args']['seconds'] >= longest_request,
            "a restart waits for the coordinator's request timeout plus its handler budget, so the failed request can't "
            'still be running')
    args = task.get('try', {}).get('args', {})
    require(args.get('url') == '${sys.get_env("COORDINATOR_URL")}' and args.get('auth') == {'type': 'OIDC'}
            and args.get('body') == '${state}',
            'coordinateSearch must call the coordinator with the current state, as the workflow service account')
    require(set(definition) == {'main', 'throttled'}, 'the workflow has only main and the throttled predicate')


def env_of(service):
    container = ((service.get('template') or [{}])[0].get('containers') or [{}])[0]
    env = container.get('env')
    require(isinstance(env, list), 'every service environment must be known at plan')
    out = {}
    for item in env:
        require(not item.get('value_source'), 'service environments carry plain values only')
        out[item.get('name')] = item.get('value')
    return out


def sa_member(project, name):
    return f'serviceAccount:qsb-{name}@{project}.iam.gserviceaccount.com'


def validate(rows, expanded):
    types = Counter(row['type'] for row in rows)
    require(not (types.keys() - ALLOWED), f'Unexpected application resource type {sorted(types.keys() - ALLOWED)}')
    for kind, names in EXPECTED.items():
        selected = [r for r in rows if r['type'] == kind]
        require(len(selected) == len(names) and {r['name'] for r in selected} == names, f'Expected only {kind}: {sorted(names)}')
    services = [r for r in rows if r['type'] == 'google_cloud_run_v2_service']
    require({r['name'] for r in services} == {'app'}, 'Cloud Run services are google_cloud_run_v2_service.app only')
    if not expanded:
        return summary(types)
    by_name = {r.get('index'): r.get('values', {}) for r in services}
    dispatcher = 'webhooks' in by_name
    require(set(by_name) == {'api', 'coordinator'} | ({'webhooks'} if dispatcher else set()),
            'One pipeline: the API and coordinator services, and the webhook dispatcher only when enabled')
    project = env_of(by_name['api']).get('GOOGLE_CLOUD_PROJECT')
    require(isinstance(project, str) and project, 'the API must name its project')
    workflow_rules(rows)
    for name, service in by_name.items():
        require(service.get('ingress') == SERVICE_INGRESS[name], f'qsb-{name} must take ingress {SERVICE_INGRESS[name]}')
        require(bool(service.get('invoker_iam_disabled')) == (name == 'api'),
                f'only the API, behind the load balancer, may skip invoker IAM; qsb-{name} keeps it')
        template = (service.get('template') or [{}])[0]
        require(template.get('max_instance_request_concurrency') == 1, f'qsb-{name} serves one request per instance')
        for scaling in template.get('scaling') or []:
            require(isinstance(scaling.get('max_instance_count'), int) and scaling['max_instance_count'] <= 10,
                    f'qsb-{name} runs on at most 10 instances')
        account = template.get('service_account')
        require(account is None or account == f'qsb-{name}@{project}.iam.gserviceaccount.com',
                f'qsb-{name} runs as its own service account')
    envs = {name: env_of(service) for name, service in by_name.items()}
    for name, env in envs.items():
        template = (by_name[name].get('template') or [{}])[0]
        if name == 'api':
            require(not (TIMING_ENV & set(env)), 'the API gets no request timeout or handler budget')
            continue
        timeout, budget = template.get('timeout'), env.get('QSB_HANDLER_BUDGET_SECONDS')
        require(budget == str(HANDLER_BUDGETS[name]), f'qsb-{name} QSB_HANDLER_BUDGET_SECONDS must be server/handler-budgets.json {name}')
        require(isinstance(timeout, str) and re.fullmatch(r'[1-9]\d*s', timeout) and env.get('QSB_REQUEST_TIMEOUT_SECONDS') == timeout[:-1],
                f'qsb-{name} receives its request timeout as QSB_REQUEST_TIMEOUT_SECONDS')
        require(int(timeout[:-1]) - HANDLER_BUDGETS[name] >= MIN_QUEUE_WAIT_SECONDS,
                f'qsb-{name} request timeout must exceed its handler budget by at least {MIN_QUEUE_WAIT_SECONDS} seconds')
        resources = ((template.get('containers') or [{}])[0].get('resources') or [{}])[0]
        require(resources.get('cpu_idle') is False, f'qsb-{name} keeps its CPU between requests (cpu_idle = false)')
    require(all(not any(k.startswith('SUPERVISED_') for k in env) for env in envs.values()), 'No supervised routing')
    require(envs['api'].get('RECORDS_COLLECTION') == envs['coordinator'].get('RECORDS_COLLECTION') == 'records'
            and envs['api'].get('FIRESTORE_DATABASE') == envs['coordinator'].get('FIRESTORE_DATABASE') == '(default)',
            'API and coordinator must use the same records')
    for name in envs.keys() - {'coordinator'}:
        require(not any(k in PROVIDER_ENV or k.startswith('RUNPOD_') or k.startswith('GPU_') for k in envs[name]),
                'Only the coordinator may receive the Runpod endpoint, key reference, grinder image, commit and GPU limits')
    coordinator = envs['coordinator']
    for key, field in GPU_ENV.items():
        require(coordinator.get(key) == str(GPU_SPEND[field]), f'{key} must be server/gpu-spend.json {field}')
    require(1 <= GPU_SPEND['workersMax'] <= 30 and GPU_SPEND['workersMin'] == 0 and 0 < GPU_SPEND['maxJobUsd'] <= 100
            and GPU_SPEND['maxJobUsd'] <= GPU_SPEND['maxRaisedJobUsd'] <= 300
            and GPU_SPEND['minUsdPerGpuHour'] > 0, 'server/gpu-spend.json must keep the reviewed GPU spend limits')
    provider = {k for k in coordinator if k in PROVIDER_ENV or k.startswith('RUNPOD_')}
    require(provider in (set(), PROVIDER_ENV),
            'The coordinator receives the Runpod endpoint, key reference, grinder image and commit together, or none')
    if provider:
        require(ENDPOINT_ID.match(str(coordinator['RUNPOD_ENDPOINT_ID'])), 'RUNPOD_ENDPOINT_ID must be an endpoint ID')
        require(GRINDER_IMAGE.match(str(coordinator['QSB_GRINDER_IMAGE'])), 'QSB_GRINDER_IMAGE must name the qsb-app-grinder image by digest')
        require(coordinator['QSB_GRINDER_COMMIT'] == PQB_COMMIT, 'QSB_GRINDER_COMMIT must be the pqb commit src/pqb-core/provenance.json pins')
    for name in envs.keys() - {'api'}:
        require('SLIPSTREAM_SECRET' not in envs[name], 'Only the API may receive the miner credential reference')
        require('QSB_SERVICE_FEE_PUBLIC_KEY' not in envs[name], 'Only the API may receive the service fee key')
    if dispatcher:
        require(set(envs['webhooks']) == RECORDS_ENV and envs['webhooks']['QSB_SERVICE'] == 'webhooks',
                'The webhook dispatcher gets only the records: no mainnet, workflow, compute, reference or credential setting')
    # Secret grants: each credential's reader is its one service, exactly when that service is given the secret.
    grants = [r for r in rows if r['type'] == 'google_secret_manager_secret_iam_member']
    require({r['name'] for r in grants} <= SECRET_GRANTS, 'Only the reviewed secret grants may exist')
    for grant in grants:
        values = grant.get('values', {})
        require(values.get('role') == 'roles/secretmanager.secretAccessor', 'Secret grants are secretAccessor only')
        secret = CREDENTIALS.get(grant['name'], CREDENTIALS['runpod_credential'])['secret']
        sid = values.get('secret_id')
        require(sid is None or str(sid).endswith(f'/secrets/{secret}'), f'The {grant["name"]} grant must be on {secret}')
        member = values.get('member')
        if grant['name'] == 'operator_runpod':
            require(member is None or re.match(r'^(user|group):', member), 'Only operators (users or groups) may read the Runpod key besides the coordinator')
    for name, credential in CREDENTIALS.items():
        own = [r for r in grants if r['name'] == name]
        require(len(own) <= 1, f'At most one {name} grant')
        if own and own[0].get('values', {}).get('member') is not None:
            require(own[0]['values']['member'] == sa_member(project, credential['service']),
                    f'The {name} grant must be for the {credential["service"]} service account')
        reference = envs[credential['service']].get(credential['env'])
        require(bool(own) == (reference is not None),
                f'The {credential["service"]} receives the {credential["secret"]} reference exactly when its read grant exists')
        require(reference is None or reference == f'projects/{project}/secrets/{credential["secret"]}/versions/latest',
                f'{credential["env"]} must name the {credential["secret"]} secret')
    require(bool([r for r in grants if r['name'] == 'operator_runpod']) <= bool(provider),
            'Operators read the Runpod key only with a provider configured')
    # Project IAM: only the reviewed roles, and the records roles each to their own service account.
    grantable = set(ROLES['grantableProjectRoles']) | {f'projects/{project}/roles/{r}' for r in ROLES['customRoles']}
    for row in (r for r in rows if r['type'] == 'google_project_iam_member'):
        values = row.get('values', {})
        require(values.get('role') in grantable, f"google_project_iam_member.{row['name']} grants unreviewed role {values.get('role')}")
        require(values.get('member') is None or not PUBLIC_MEMBERS.match(values['member']), 'No public project grant')
        if row['name'] == 'records':
            require(values.get('role') == f'projects/{project}/roles/{RECORDS_ROLES[row.get("index")]}'
                    and (values.get('member') is None or values['member'] == sa_member(project, row.get('index'))),
                    f'qsb-{row.get("index")} reaches records through {RECORDS_ROLES[row.get("index")]} only')
        if row['name'] == 'operator':
            require(re.match(r'^(user|group):', str(values.get('member'))), 'Operator grants go to users or groups')
    # Cloud Run invokers: each private service's one caller.
    invokers = [r for r in rows if r['type'] == 'google_cloud_run_v2_service_iam_member']
    require({r['name'] for r in invokers} == {'coordinator_invoker'} | ({'webhooks_invoker'} if dispatcher else set()),
            'The coordinator and the dispatcher each have exactly one invoker grant')
    for row in invokers:
        service, caller = INVOKERS[row['name']]
        values = row.get('values', {})
        # Once the service exists, the provider records the grant's name as the service's full resource name.
        require(values.get('role') == 'roles/run.invoker'
                and values.get('name') in (None, f'qsb-{service}',
                                           f'projects/{project}/locations/{STACK_REGION}/services/qsb-{service}')
                and values.get('member') in (None, sa_member(project, caller)),
                f'Only qsb-{caller} may invoke qsb-{service}')
    schedules = [r for r in rows if r['type'] == 'google_cloud_scheduler_job']
    require(len(schedules) == (1 if dispatcher else 0), 'The webhook schedule comes only with the dispatcher')
    for row in schedules:
        values = row.get('values', {})
        target = (values.get('http_target') or [{}])[0]
        require((values.get('retry_config') or [{}])[0].get('retry_count') == 0
                and target.get('body') in (None, base64.b64encode(b'{}').decode())
                and not target.get('oauth_token')
                and (target.get('oidc_token') or [{}])[0].get('service_account_email') in (None, f'qsb-scheduler@{project}.iam.gserviceaccount.com'),
                'The webhook schedule must call the dispatcher with an empty JSON object, as the scheduler, with no retry')
    accounts = [r for r in rows if r['type'] == 'google_service_account']
    expected_accounts = {('runtime', n) for n in by_name} | {('workflow', None)} | ({('scheduler', 0)} if dispatcher else set())
    require({(r['name'], r.get('index')) for r in accounts} == expected_accounts,
            'One service account per service, the workflow and, with the dispatcher, its schedule')
    database = next(r for r in rows if r['type'] == 'google_firestore_database').get('values', {})
    require(database.get('delete_protection_state') == 'DELETE_PROTECTION_ENABLED'
            and database.get('point_in_time_recovery_enablement') == 'POINT_IN_TIME_RECOVERY_ENABLED',
            'Durable records require delete protection and PITR')
    return summary(types)


def summary(types):
    return {'resourcesExcludingFrontendObjects': sum(v for k, v in types.items() if k != 'google_storage_bucket_object'),
            'frontendObjects': types.get('google_storage_bucket_object', 0), 'resourceTypes': dict(sorted(types.items()))}


def module_resources(module):
    rows = [r for r in module.get('resources', []) if r.get('mode') == 'managed']
    for child in module.get('child_modules', []):
        rows.extend(module_resources(child))
    return rows


def deploy_checks(plan, first_apply):
    """What a deployment plan must satisfy beyond the inventory."""
    region = (plan.get('variables', {}).get('region') or {}).get('value')
    require(region == STACK_REGION, f'var.region is {region}: QSB runs only in {STACK_REGION}')
    gone = [r['address'] for r in plan.get('resource_drift', [])
            if r.get('mode') == 'managed' and 'delete' in r.get('change', {}).get('actions', [])]
    require(not gone, f'{len(gone)} resources in state were not found (e.g. {", ".join(gone[:3])}): deleted '
                      'outside Terraform, or planned with the wrong credentials. Investigate before applying')
    # A wrong state loads empty, and a plan against it only creates: a second stack. Only a first apply may.
    existing = module_resources((plan.get('prior_state') or {}).get('values', {}).get('root_module', {}))
    require(first_apply or existing, 'the state holds no resources: wrong backend? A new stack needs --first-apply')
    rows = module_resources(plan['planned_values']['root_module'])
    project = (plan.get('variables', {}).get('project') or {}).get('value')
    # Once a regional Compute resource exists, the provider records its region as that region's URL.
    region_url = f'https://www.googleapis.com/compute/v1/projects/{project}/regions/{region}'
    for row in rows:
        values = row.get('values', {})
        for key in ('region', 'location', 'location_id'):
            if isinstance(values.get(key), str) and values[key]:
                require(values[key].lower() in (region, 'global') or values[key] == region_url,
                        f"{row['address']} is planned in {values[key]}, not {region}")
    names = [r['values'].get('name', '') for r in rows if r['type'] == 'google_cloud_run_v2_service']
    accounts = [r['values'].get('account_id', '') for r in rows if r['type'] == 'google_service_account']
    require(names and all(n.startswith('qsb-') for n in names + accounts), 'services and service accounts must be qsb-*')
    if first_apply:
        actions = {tuple(r['change']['actions']) for r in plan.get('resource_changes', []) if r.get('mode') == 'managed'}
        require(actions <= {('create',)}, 'first apply must be create-only: the state must be empty and no resource may '
                                          'already exist')
    return {'deployChecks': 'passed', 'firstApply': first_apply, 'region': region}


MOCK_RUNS = {'baseline', 'configured_single_pipeline', 'miner_credential_api_only', 'webhook_dispatcher_enabled',
             'service_fee_public_key_only'}


def main():
    root = Path(__file__).resolve().parents[1]
    static_rules(root)
    frontend_order_rules(root)
    if len(sys.argv) == 1:
        rows = [{'type': t, 'name': n} for _, text in sources(root) for k, t, n, _, _ in blocks(text, ('resource',))]
        result = validate(rows, False)
        result = {'evidence': 'source-declarations-only', 'resourceDeclarations': len(rows), 'declaredResourceTypes': result['resourceTypes']}
    else:
        flags = [a for a in sys.argv[1:] if a.startswith('--')]
        paths = [a for a in sys.argv[1:] if not a.startswith('--')]
        require(len(paths) == 1 and set(flags) <= {'--deploy', '--first-apply'} and
                ('--first-apply' not in flags or '--deploy' in flags),
                'Usage: check-single-pipeline.py [plan.json [--deploy [--first-apply]]]')
        content = Path(paths[0]).read_text()
        try:
            plan = json.loads(content)
        except json.JSONDecodeError:
            require(not flags, '--deploy and --first-apply need a saved plan from terraform show -json, not terraform test output')
            events = [json.loads(line) for line in content.splitlines() if line.strip()]
            require(any(e.get('type') == 'test_summary' and e['test_summary']['status'] == 'pass' for e in events),
                    'Terraform test suite must pass before its mock plans count as evidence')
            result = {'evidence': 'mock-provider-plan-inventory', 'runs': {}}
            for event in events:
                name = event.get('@testrun')
                if event.get('type') == 'test_plan':
                    frontend_key_rules(event['test_plan'].get('resource_changes', []))
                if event.get('type') == 'test_plan' and name in MOCK_RUNS:
                    rows = [dict(row, values=row['change']['after'])
                            for row in event['test_plan']['resource_changes']
                            if row.get('mode') == 'managed' and row['change']['after'] is not None]
                    result['runs'][name] = validate(rows, True)
            require(set(result['runs']) == MOCK_RUNS,
                    'The baseline, configured-provider, miner-credential, webhook-dispatcher and service-fee plans are all required')
        else:
            frontend_key_rules(plan.get('resource_changes', []))
            result = validate(module_resources(plan['planned_values']['root_module']), True)
            result['evidence'] = 'saved-plan-inventory'
            if '--deploy' in flags:
                result.update(deploy_checks(plan, '--first-apply' in flags))
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, StopIteration) as exc:
        print(f'Single pipeline inventory failed: {exc}', file=sys.stderr)
        sys.exit(1)
