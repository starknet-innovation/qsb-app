#!/usr/bin/env python3
"""Helpers for .github/workflows/deploy.yml. The repository is public, so its Actions logs and step summaries are too.

The build job's archive is unpacked here too, since the jobs that unpack it hold credentials (unpack).

Plans, applies and gcloud output carry project numbers, service account emails and resource IDs. Nothing from them
reaches the log except through redact(), but the summary's settings table: setting names, the values of settings that
identify nothing, and counts. The raw output goes to a private log file, which the workflow keeps in the state bucket.

  run LOG [--ok CODES] -- CMD...   run CMD with its output in LOG; on failure print only its redacted errors
  masks TFVARS                     print ::add-mask:: for the tfvars' identifying values, and record them for redact()
  masks --outputs OUTPUTS_JSON     the same for every value `terraform output -json` returns, except source_commit
  summary PLAN_JSON                a Markdown summary of a saved plan's changes, redacted but for its settings table,
                                   for the step summary
  redact                           redact stdin to stdout
  require-approver                 fail unless the qsb-deploy environment requires a reviewer
  subject                          print the subject of this job's GitHub OIDC token, which names nothing private
  single-subject PLAN_POLICY_JSON DEPLOY_POLICY_JSON
                                   fail unless qsb-plan's IAM policy admits only the main branch's workload identity
                                   subject and qsb-deploy's only the qsb-deploy environment's, in QSB_WIF_PROVIDER's pool
  unpack BUILD_TAR DEST            extract the build job's archive into DEST: files and directories under .build only
"""
import base64
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

PATTERNS = [
    # OAuth access tokens and the like, should a tool ever quote one in an error.
    (re.compile(r'\bya29\.[A-Za-z0-9._-]+'), '<token>'),
    (re.compile(r'("(?:access_token|id_token|refresh_token|private_key)"\s*:\s*)"[^"]*"'), r'\1"<redacted>"'),
    (re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.iam\.gserviceaccount\.com'), '<service-account>'),
    (re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[a-z]{2,}'), '<email>'),
    (re.compile(r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b'), '<uuid>'),
    (re.compile(r'(?<!\d)\d{10,13}(?!\d)'), '<project-number>'),
    (re.compile(r'\bhttps://[a-z0-9-]+\.a\.run\.app\b'), '<service-url>'),
    (re.compile(r'/workloadIdentityPools/[^\s"\'/]+(?:/providers/[^\s"\'/]+)?'), '/workloadIdentityPools/<pool>'),
    (re.compile(r'\[id=[^\]]*\]'), '[id=<redacted>]'),
    # Provider errors name the resource in parentheses: "reading Service (projects/x/locations/y/services/z)".
    (re.compile(r'(\b(?:reading|creating|updating|deleting|waiting for|describing|listing|(?:un)?labeling|modifying|'
                r'putting|setting|flattening|expanding|importing|finding|refreshing)\b[^()\n]{0,80}?)\([^)\s]{6,}\)', re.I),
     r'\1(<id>)'),
]
# The resource whose input records every tfvars setting as last applied (terraform/data.tf). The summary compares the
# plan's with it. Its `shown` values are public or name nothing; its `identifying` ones appear only as a count and a
# digest, and the digest is never printed.
SETTINGS = 'terraform_data.deploy_settings'
MAX_ERROR_LINES = 60
ENVIRONMENT = 'qsb-deploy'


def literals():
    path = os.environ.get('QSB_REDACT_FILE')
    if not path or not Path(path).is_file():
        return []
    return sorted({l for l in Path(path).read_text().splitlines() if l}, key=len, reverse=True)


def redact(text, extra=None):
    for value in (literals() if extra is None else extra):
        text = text.replace(value, '<redacted>')
    for pattern, replacement in PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def identifying(value):
    """A tfvars string worth masking: an email, a resource name, a project number, or anything that locates a resource."""
    return isinstance(value, str) and len(value) >= 6 and bool(re.search(r'[:/@]|\d{10}', value))


def strings(value):
    if isinstance(value, dict):
        for v in value.values():
            yield from strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from strings(v)
    elif isinstance(value, str):
        yield value


def record(values):
    path = os.environ.get('QSB_REDACT_FILE')
    if path:
        with open(path, 'a') as f:
            f.writelines(v + '\n' for v in values)
    return [f'::add-mask::{v}' for v in values]


# tfvars whose value names a resource without looking like one: the Runpod endpoint's ID is letters and digits only.
OPAQUE_IDS = ['runpod_endpoint_id']


def masks(tfvars_path):
    tfvars = json.loads(Path(tfvars_path).read_text())
    opaque = {tfvars[k] for k in OPAQUE_IDS if isinstance(tfvars.get(k), str) and len(tfvars[k]) >= 6}
    return record(sorted({v for v in strings(tfvars) if identifying(v)} | opaque))


def output_masks(outputs_path):
    """Every string output: IDs such as the API's don't look identifying, so none are left to chance."""
    outputs = json.loads(Path(outputs_path).read_text())
    return record(sorted({v for name, o in outputs.items() if name != 'source_commit'
                          for v in strings(o.get('value')) if len(v) >= 6}))


def error_excerpt(output):
    """The redacted output of a failed command from its first error on, or its last lines when it named none."""
    lines = output.splitlines()
    first = next((i for i, line in enumerate(lines) if re.match(
        r'^\s*(?:│\s*)?(?:Error\b|ERROR:|fatal error|Traceback|Single pipeline inventory failed)', line)), None)
    picked = lines[first:] if first is not None else lines[-20:]
    return redact('\n'.join(picked[:MAX_ERROR_LINES]))


def run(log, ok, cmd):
    with open(log, 'a') as out:
        out.write(f'$ {" ".join(cmd)}\n')
        out.flush()
        start = out.tell()
        child = subprocess.Popen(cmd, stdout=out, stderr=subprocess.STDOUT)
        # If an interrupt reaches Terraform, it stops cleanly and saves its state; this wrapper keeps waiting rather
        # than killing it, as subprocess.run would. A cancelled job may still kill the tree before that: don't
        # cancel mid-apply.
        previous = {sig: signal.signal(sig, lambda *_: None) for sig in (signal.SIGINT, signal.SIGTERM)}
        try:
            code = child.wait()
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    if code not in ok:
        print(f'{Path(cmd[0]).name} failed with exit code {code}; redacted errors follow. '
              f'The full log is kept privately with the deploy record.')
        with open(log, errors='replace') as f:
            f.seek(start)
            print(error_excerpt(f.read()))
    return code


def changed_paths(before, after, path=''):
    if isinstance(before, dict) and isinstance(after, dict):
        out = []
        for k in sorted(set(before) | set(after)):
            out += changed_paths(before.get(k), after.get(k), f'{path}.{k}' if path else str(k))
        return out
    if isinstance(before, list) and isinstance(after, list) and len(before) == len(after):
        out = []
        for i, (b, a) in enumerate(zip(before, after)):
            out += changed_paths(b, a, f'{path}[{i}]')
        return out
    return [] if before == after else [path or '(value)']


def unknown_paths(unknown, path=''):
    if unknown is True:
        return [path or '(value)']
    if isinstance(unknown, dict):
        return [p for k, v in sorted(unknown.items()) for p in unknown_paths(v, f'{path}.{k}' if path else str(k))]
    if isinstance(unknown, list):
        return [p for i, v in enumerate(unknown) for p in unknown_paths(v, f'{path}[{i}]')]
    return []


def action_name(actions):
    if actions in (['delete', 'create'], ['create', 'delete']):
        return 'replace'
    return actions[0] if len(actions) == 1 else '+'.join(actions)


def settings_rows(change):
    """The settings table's rows and the names that change, from the plan's change to the settings record: what the
    last apply that completed recorded against what this plan would. A setting with no earlier record counts as
    changed."""
    change = change or {}
    before, after = ((change.get(side) or {}).get('input') or {} for side in ('before', 'after'))
    rows, changed = [], []

    def row(name, was, now, differs):
        rows.append(f'| `{name}` | {was} | {now} | {"**changed**" if differs else ""} |')
        if differs:
            changed.append(name)

    def group(side, key):
        return side.get(key) if isinstance(side.get(key), dict) else {}

    shown_before, shown_after = group(before, 'shown'), group(after, 'shown')
    for name in sorted(set(shown_before) | set(shown_after)):
        was = f'`{json.dumps(shown_before[name])}`' if name in shown_before else 'not recorded'
        now = f'`{json.dumps(shown_after[name])}`' if name in shown_after else 'removed'
        row(name, was, now, name not in shown_before or name not in shown_after
            or shown_before[name] != shown_after[name])
    hidden_before, hidden_after = group(before, 'identifying'), group(after, 'identifying')

    def count(entry):
        n = entry.get('count')
        return f'{n} value' + ('' if n == 1 else 's')

    for name in sorted(set(hidden_before) | set(hidden_after)):
        was = count(hidden_before[name]) if name in hidden_before else 'not recorded'
        now = count(hidden_after[name]) if name in hidden_after else 'removed'
        row(name, was, now, hidden_before.get(name) != hidden_after.get(name))
    return rows, changed


def summary(plan, commit='', plan_digest=''):
    rows, label_only, counts = [], Counter(), Counter()
    for rc in plan.get('resource_changes', []):
        if rc.get('mode') != 'managed':
            continue
        change = rc['change']
        action = action_name(change['actions'])
        counts[action] += 1
        if action == 'no-op':
            continue
        paths = []
        if action == 'update':
            paths = sorted(set(changed_paths(change.get('before'), change.get('after'))) |
                           set(unknown_paths(change.get('after_unknown'))))
            if paths and all(p.split('.')[0].split('[')[0] in ('labels', 'terraform_labels', 'effective_labels') for p in paths):
                label_only[rc['type']] += 1
                continue
        shown = ', '.join(f'`{p}`' for p in paths[:8]) + (f' and {len(paths) - 8} more' if len(paths) > 8 else '')
        if rc['address'] != SETTINGS:
            rows.append(f'| `{rc["address"]}` | {action} | {shown} |')
    settings, settings_changed = settings_rows(next(
        (rc['change'] for rc in plan.get('resource_changes', []) if rc.get('address') == SETTINGS), None))
    out = ['## App stack plan', '']
    if commit:
        out.append(f'Commit `{commit}`' + (f', plan sha256 `{plan_digest}`' if plan_digest else '') + '.')
        out.append('')
    out.append((', '.join(f'{n} {a}' for a, n in sorted(counts.items()) if a != 'no-op') or 'No changes.') +
               (', counting the record of settings.' if settings_changed else ''))
    if counts['delete'] or counts['replace']:
        out += ['', f'**{counts["delete"]} destroyed and {counts["replace"]} replaced: check these before approving.**']
    if settings_changed:
        out += ['', '**Settings that change: ' + ', '.join(f'`{n}`' for n in settings_changed) +
                '. Check each against the tfvars you meant to deploy before approving.**']
    if settings:
        table = ['', '| Setting | Last completed apply | This plan | |', '| --- | --- | --- | --- |', *settings]
    else:
        table = ['', '**This plan records no settings: don\'t approve it.**']
    rest = []
    if rows:
        rest += ['', '| Resource | Action | Changed attributes |', '| --- | --- | --- |', *rows]
    if label_only:
        rest += ['', 'Labels only: ' + ', '.join(f'{n} × `{t}`' for t, n in sorted(label_only.items())) + '.']
    # The settings table holds only setting names, shown values and counts, none of them identifying. It isn't
    # redacted: a limit of ten digits or more would otherwise read as a project number.
    return redact('\n'.join(out)) + '\n' + '\n'.join(table) + '\n' + redact('\n'.join(rest) + '\n')


def approvers(environment):
    """How many reviewers an environment (GitHub's environment API response) requires before its jobs run."""
    return sum(len(rule.get('reviewers') or []) for rule in (environment or {}).get('protection_rules') or []
               if rule.get('type') == 'required_reviewers')


def require_approver():
    # GitHub creates a missing environment on first use, with no protection rules; the apply would then run unapproved.
    request = urllib.request.Request(
        f'https://api.github.com/repos/{os.environ["GITHUB_REPOSITORY"]}/environments/{ENVIRONMENT}',
        headers={'Authorization': f'Bearer {os.environ["GH_TOKEN"]}', 'Accept': 'application/vnd.github+json',
                 'X-GitHub-Api-Version': '2022-11-28'})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            environment = json.load(response)
    except (urllib.error.URLError, ValueError):
        environment = None
    if approvers(environment) < 1:
        print(f'The {ENVIRONMENT} environment must exist and require at least one reviewer.')
        return 1
    return 0


def token_subject(token):
    """The sub claim of a JWT, unverified: only to show which subject a job would present."""
    payload = token.split('.')[1]
    return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))['sub']


def subject():
    # An audience no workload identity provider accepts: this token is only read for its subject, then dropped.
    request = urllib.request.Request(
        os.environ['ACTIONS_ID_TOKEN_REQUEST_URL'] + '&audience=qsb-subject-check',
        headers={'Authorization': f'Bearer {os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]}'})
    with urllib.request.urlopen(request, timeout=30) as response:
        print(f'This job\'s OIDC subject: {token_subject(json.load(response)["value"])}')
    return 0


def single_subject(policy, pool, suffix):
    """The prefix of the one federated subject a service account's IAM policy lets impersonate it, or None unless
    that is all the policy holds: one subject of `pool` ending in `suffix`, no set of principals (a whole repository
    or pool), no other member, no other role."""
    bindings = (policy or {}).get('bindings') or []
    members = [m for b in bindings for m in b.get('members') or []]
    if (len(bindings) != 1 or bindings[0].get('role') != 'roles/iam.workloadIdentityUser'
            or 'condition' in bindings[0] or len(members) != 1):
        return None
    match = re.fullmatch(re.escape(f'principal://iam.googleapis.com/{pool}/subject/') + r'(repo:[^:]+)' +
                         re.escape(suffix), members[0])
    return match and match[1]


def subjects_split(provider, plan_policy, deploy_policy):
    """Whether qsb-plan admits only this repository's main branch and qsb-deploy only its qsb-deploy environment,
    both through the pool of the workload identity provider the deploy uses."""
    pool, _, name = (provider or '').partition('/providers/')
    if not name or not re.fullmatch(r'projects/\d+/locations/global/workloadIdentityPools/[a-z0-9-]+', pool):
        return False
    plan = single_subject(plan_policy, pool, ':ref:refs/heads/main')
    return bool(plan) and plan == single_subject(deploy_policy, pool, f':environment:{ENVIRONMENT}')


BUILD_DIR = '.build'


def unpack(archive, dest):
    """Extract the build job's archive into dest. That job runs npm and bundlers without credentials; the jobs that
    unpack its archive hold the deploy's. So the archive may add nothing but regular files and directories under
    .build, each named once and no file used as a directory: a member anywhere else could replace a script or add a
    Terraform file those jobs then run."""
    dest = Path(dest)
    if (dest / BUILD_DIR).exists() or (dest / BUILD_DIR).is_symlink():
        print(f'{BUILD_DIR} already exists in the destination.')
        return 1
    try:
        with tarfile.open(archive, 'r:') as tar:
            members = tar.getmembers()
            files = {m.name for m in members if m.isreg()}
            for member in members:
                parts = member.name.split('/')
                if (parts[0] != BUILD_DIR or any(p in ('', '.', '..') for p in parts[1:]) or '\x00' in member.name
                        or not (member.isreg() or member.isdir())
                        or any('/'.join(parts[:i]) in files for i in range(1, len(parts)))):
                    print(f'The build archive holds something other than a file or directory under {BUILD_DIR}.')
                    return 1
            if len({m.name for m in members}) != len(members):
                print('The build archive names something twice.')
                return 1
            if not any(m.name == BUILD_DIR and m.isdir() for m in members):
                print(f'The build archive has no {BUILD_DIR} directory.')
                return 1
            tar.extractall(dest, members=members, filter='data')
    except (tarfile.TarError, OSError, ValueError):
        shutil.rmtree(dest / BUILD_DIR, ignore_errors=True)
        print('The build archive is not an uncompressed tar of a build, or could not be extracted.')
        return 1
    return 0


def main(argv):
    if argv[:1] == ['run'] and '--' in argv:
        head, cmd = argv[1:argv.index('--')], argv[argv.index('--') + 1:]
        ok = {0}
        if len(head) == 3 and head[1] == '--ok':
            ok, head = {int(c) for c in head[2].split(',')}, head[:1]
        if len(head) != 1 or not cmd:
            raise SystemExit(__doc__)
        return run(head[0], ok, cmd)
    if argv[:1] == ['masks'] and len(argv) == 2:
        print('\n'.join(masks(argv[1])))
        return 0
    if argv[:2] == ['masks', '--outputs'] and len(argv) == 3:
        print('\n'.join(output_masks(argv[2])))
        return 0
    if argv[:1] == ['summary'] and len(argv) == 2:
        sys.stdout.write(summary(json.loads(Path(argv[1]).read_text()), os.environ.get('GITHUB_SHA', ''),
                                 os.environ.get('QSB_PLAN_DIGEST', '')))
        return 0
    if argv == ['require-approver']:
        return require_approver()
    if argv == ['subject']:
        return subject()
    if argv[:1] == ['single-subject'] and len(argv) == 3:
        if subjects_split(os.environ.get('QSB_WIF_PROVIDER'), *(json.loads(Path(path).read_text()) for path in argv[1:])):
            return 0
        print('qsb-plan must admit only the main branch\'s workload identity subject and qsb-deploy only the '
              'qsb-deploy environment\'s. See ops/github-gcp/README.md.')
        return 1
    if argv[:1] == ['unpack'] and len(argv) == 3:
        return unpack(argv[1], argv[2])
    if argv == ['redact']:
        sys.stdout.write(redact(sys.stdin.read()))
        return 0
    raise SystemExit(__doc__)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
