"""Runpod serverless worker: one search unit on the upstream pqb CUDA grinder.

A job carries only public data: the work packet, the grinder problem derived from it and the
unit to search. The worker re-derives the problem from the packet with upstream's own code, runs
upstream's grinder binary on it, re-derives every hit the grinder writes (`pqb.gpu.HitChecker`)
and returns the hit lines that are full solutions. The coordinator verifies them again on its
own CPU; nothing returned here is marked verified.

The job logic (`run_job`) needs neither the `runpod` package nor a GPU: `main` is the only place
that imports `runpod`, and the grinder executable is a field of `Settings`.
"""
import base64
import binascii
import hashlib
import json
import os
import queue
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time

from pqb import fleet as _fleet
from pqb import gpu as _gpu
from pqb import grind as _grind

PROTOCOL = 'pqb-v1'
SEARCH_VERSION = 'pqb-grinder-v1'
STAGES = ('pinning', 'round0', 'round1')
MAX_CANDIDATES = 32
MAX_GRIND_SECONDS = 360
MAX_PACKET_CHARS = 1 << 20
MAX_PROBLEM_BASE64_CHARS = 1 << 20
MAX_SAFE_INTEGER = (1 << 53) - 1
POLL_SECONDS = 0.25
# The grinder ends by itself at --seconds. This is how long past that point it may take to exit
# before it is killed, and how long a signalled grinder gets before SIGKILL.
EXIT_GRACE_SECONDS = 15
TERMINATE_GRACE_SECONDS = 5

INPUT_KEYS = frozenset((
    'protocol', 'searchVersion', 'kernelCommit', 'manifestHash', 'stage', 'attempt', 'workRange',
    'requestToken', 'grindSeconds', 'packetJson', 'problemBase64', 'problemSha256'))
PIN_RANGE_KEYS = frozenset(('version', 'start', 'count'))
ROUND_RANGE_KEYS = frozenset(('version', 'start', 'count', 'prefixStart', 'prefixCount'))
# Integers a packet written by JavaScript may carry as decimal strings (upstream's JS reader
# accepts either form); upstream's Python code needs them as integers.
PACKET_INTEGER_FIELDS = (('nonce_space',), ('nonce_start',), ('nonce_count',), ('pin_nonce',),
                         ('menu', 'r_inv'), ('fixed_sig', 'r'), ('fixed_sig', 's'))

_HEX40 = re.compile(r'[0-9a-f]{40}\Z')
_HEX64 = re.compile(r'[0-9a-f]{64}\Z')
_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z')
# Up to 78 digits: a packet's curve-order integers are 256 bits.
_DECIMAL = re.compile(r'(0|[1-9][0-9]{0,77})\Z')


class Rejected(Exception):
    """The job is not one this worker runs: its output is status "failed"."""


class GrinderFault(Exception):
    """The grinder, or what it reported, cannot be trusted: its output is status "failed"."""


class Settings:
    """What the image fixes: the pqb commit, and the grinder binary with its sha256."""

    def __init__(self, kernel_commit, grinder_path, grinder_sha256,
                 gate_bits=_gpu.DEFAULT_GATE_BITS):
        if not _HEX40.match(kernel_commit or ''):
            raise ValueError('the pqb commit must be 40 lowercase hex characters')
        if not _HEX64.match(grinder_sha256 or ''):
            raise ValueError('the grinder sha256 must be 64 lowercase hex characters')
        self.kernel_commit = kernel_commit
        self.grinder_path = grinder_path
        self.grinder_sha256 = grinder_sha256
        self.gate_bits = gate_bits

    @classmethod
    def from_env(cls, env=None):
        env = os.environ if env is None else env
        with open(env['QSB_GRINDER_SHA256_FILE']) as f:
            digest = f.read().strip()
        return cls(env['QSB_PQB_COMMIT'], env['QSB_GRINDER_BIN'], digest)


# ------------------------------------------------------------------------------------ input
def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _decimal(v, name):
    if not isinstance(v, str) or not _DECIMAL.match(v):
        raise Rejected('%s must be a decimal string' % name)
    return int(v)


def _count(v, name):
    if not _is_int(v) or not 1 <= v <= MAX_SAFE_INTEGER:
        raise Rejected('%s must be a positive integer' % name)
    return v


def input_sha256(job):
    """The identity both sides compute over the fields that name a unit of work."""
    text = '\n'.join([job['requestToken'], job['manifestHash'], job['stage'],
                      str(job['attempt']), job['problemSha256'], job['workRange']['start'],
                      str(job['workRange']['count']), str(job['grindSeconds'])])
    return hashlib.sha256(text.encode()).hexdigest()


def validate_input(raw, settings):
    """The job input, checked field by field. Raises Rejected."""
    if not isinstance(raw, dict):
        raise Rejected('the input must be an object')
    if set(raw) != INPUT_KEYS:
        raise Rejected('the input must have exactly the fields of the worker contract')
    if raw['protocol'] != PROTOCOL:
        raise Rejected('protocol must be %s' % PROTOCOL)
    if raw['searchVersion'] != SEARCH_VERSION:
        raise Rejected('searchVersion must be %s' % SEARCH_VERSION)
    if raw['kernelCommit'] != settings.kernel_commit:
        raise Rejected('kernelCommit is not the pqb commit this image was built from')
    if not isinstance(raw['manifestHash'], str) or not _HEX64.match(raw['manifestHash']):
        raise Rejected('manifestHash must be 64 lowercase hex characters')
    if not isinstance(raw['stage'], str) or raw['stage'] not in STAGES:
        raise Rejected('stage must be one of %s' % ', '.join(STAGES))
    if not _is_int(raw['attempt']) or not 0 <= raw['attempt'] <= MAX_SAFE_INTEGER:
        raise Rejected('attempt must be a non-negative integer')
    if not isinstance(raw['requestToken'], str) or not _UUID.match(raw['requestToken']):
        raise Rejected('requestToken must be a lowercase UUID')
    if not _is_int(raw['grindSeconds']) or not 1 <= raw['grindSeconds'] <= MAX_GRIND_SECONDS:
        raise Rejected('grindSeconds must be an integer from 1 to %d' % MAX_GRIND_SECONDS)
    if not isinstance(raw['packetJson'], str) or not 0 < len(raw['packetJson']) <= MAX_PACKET_CHARS:
        raise Rejected('packetJson must be a string of at most %d characters' % MAX_PACKET_CHARS)
    if not isinstance(raw['problemBase64'], str) or \
            not 0 < len(raw['problemBase64']) <= MAX_PROBLEM_BASE64_CHARS:
        raise Rejected('problemBase64 must be a string of at most %d characters'
                       % MAX_PROBLEM_BASE64_CHARS)
    if not isinstance(raw['problemSha256'], str) or not _HEX64.match(raw['problemSha256']):
        raise Rejected('problemSha256 must be 64 lowercase hex characters')
    wr = raw['workRange']
    if not isinstance(wr, dict):
        raise Rejected('workRange must be an object')
    pinning = raw['stage'] == 'pinning'
    if set(wr) != (PIN_RANGE_KEYS if pinning else ROUND_RANGE_KEYS):
        raise Rejected('workRange does not have the fields of a %s unit' % raw['stage'])
    if wr['version'] != SEARCH_VERSION:
        raise Rejected('workRange.version must be %s' % SEARCH_VERSION)
    _decimal(wr['start'], 'workRange.start')
    _count(wr['count'], 'workRange.count')
    if pinning:
        if wr['start'] != str(raw['attempt']) or wr['count'] != 1:
            raise Rejected('a pinning workRange is the unit counter: start = attempt, count = 1')
    else:
        _decimal(wr['prefixStart'], 'workRange.prefixStart')
        _count(wr['prefixCount'], 'workRange.prefixCount')
    try:
        problem = base64.b64decode(raw['problemBase64'], validate=True)
    except (binascii.Error, ValueError):
        raise Rejected('problemBase64 is not base64') from None
    if hashlib.sha256(problem).hexdigest() != raw['problemSha256']:
        raise Rejected('problemSha256 is not the sha256 of the supplied problem')
    return dict(raw, problem=problem)


def load_packet(text, directory):
    """The packet, read the way upstream reads a packet file."""
    path = os.path.join(directory, 'packet.json')
    with open(path, 'w') as f:
        f.write(text)
    packet = _grind.Packet.load(path)
    if not isinstance(packet.raw, dict):
        raise Rejected('packetJson is not a work packet')
    for keys in PACKET_INTEGER_FIELDS:
        at = packet.raw
        for k in keys[:-1]:
            at = at.get(k) if isinstance(at, dict) else None
        if isinstance(at, dict) and isinstance(at.get(keys[-1]), str):
            at[keys[-1]] = _decimal(at[keys[-1]], 'packet %s' % '.'.join(keys))
    return packet


class Unit:
    """A validated job: the packet, the problem re-derived from it, and the range to search."""

    def __init__(self, job, settings, directory):
        try:
            self.packet = load_packet(job['packetJson'], directory)
            self.prob = _gpu.problem_from_packet(self.packet, gate_bits=settings.gate_bits)
            _gpu.check_problem(self.packet, self.prob)
            derived = _gpu.problem_txt(self.prob).encode()
        except Rejected:
            raise
        except Exception as e:
            raise Rejected('the packet does not give a grinder problem: %s' % _brief(e)) from None
        if derived != job['problem']:
            raise Rejected('the supplied problem is not the one the packet derives')
        track = 'pin' if job['stage'] == 'pinning' else job['stage']
        if self.prob['track'] != track:
            raise Rejected('the packet is a %s problem, not %s'
                           % (self.prob['track'], job['stage']))
        p = self.prob
        self.width = p['K'] * p['npts'] * p['nenc'] * p['H']
        self.round = p['kind'] == 'round'
        self.problem = job['problem']
        self.grind_seconds = job['grindSeconds']
        if self.round:
            wr = job['workRange']
            self.ledger = _fleet.RoundLedger(p['n_slots'], p['t'], chunks=1)
            self.lo = int(wr['prefixStart'])
            self.hi = self.lo + wr['prefixCount']
            if self.hi > self.ledger.prefixes:
                raise Rejected('workRange is outside the round: it has %d prefixes'
                               % self.ledger.prefixes)
            self.start = self.ledger.z_at(self.lo)
            self.end = self.ledger.z_at(self.hi)
            if int(wr['start']) != self.start or wr['count'] != self.end - self.start:
                raise Rejected('workRange start and count are not the subset ranks of its prefixes')


# ------------------------------------------------------------------------------------ grinder
class _Tail:
    """Whole lines appended to a file since the last read."""

    def __init__(self, path):
        self.path, self.offset = path, 0

    def lines(self):
        try:
            with open(self.path, 'rb') as f:
                f.seek(self.offset)
                body = f.read()
        except FileNotFoundError:
            return []
        cut = body.rfind(b'\n') + 1
        self.offset += cut
        return [ln for ln in body[:cut].decode('utf-8', 'replace').splitlines() if ln.strip()]


def _pump(stream, out):
    for line in iter(stream.readline, b''):
        out.put(line.decode('utf-8', 'replace').strip())
    stream.close()


def _stop(proc):
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(TERMINATE_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def _brief(e):
    return ('%s: %s' % (type(e).__name__, e))[:300]


class Search:
    """One grinder process on one unit, its hits re-derived as they are written."""

    def __init__(self, unit, settings, directory, checker):
        self.unit, self.settings, self.dir, self.checker = unit, settings, directory, checker
        self.candidates = []
        self.device = None
        self.zblocks = 0              # pinning: from the grinder's @batch lines
        self.done = []                # rounds: the prefix ranges the done file records
        self.finished = False         # the grinder printed @done
        self.stopped = False          # this worker stopped the grinder

    def _path(self, name):
        return os.path.join(self.dir, name)

    def _hits(self, tail):
        u, ck = self.unit, self.checker
        for line in tail.lines():
            before = len(ck.solutions)
            c = ck.check(line)
            if u.round and not u.start <= c.nonce < u.end:
                raise GrinderFault('hit %r is from a subset outside the assigned range'
                                   % line[:120])
            if len(ck.solutions) > before and len(self.candidates) < MAX_CANDIDATES:
                self.candidates.append(line)

    def _done(self, tail):
        u = self.unit
        for line in tail.lines():
            parts = line.split()
            if len(parts) != 2 or not all(_DECIMAL.match(x) for x in parts):
                raise GrinderFault('unreadable done record %r' % line[:80])
            lo, hi = int(parts[0]), int(parts[1])
            if not u.lo <= lo < hi <= u.hi or any(lo < b and a < hi for a, b in self.done):
                raise GrinderFault('done record %d %d is not a new part of the assigned range'
                                   % (lo, hi))
            self.done.append((lo, hi))

    def covered(self):
        at = self.unit.lo
        for lo, hi in sorted(self.done):
            if lo != at:
                return False
            at = hi
        return at == self.unit.hi

    def _log(self, lines):
        u = self.unit
        while True:
            try:
                line = lines.get_nowait()
            except queue.Empty:
                return
            if line.startswith('@lost'):
                raise GrinderFault('the grinder lost the hits of a batch: %s' % line[5:125])
            try:
                if line.startswith('@setup'):
                    self.device = str(json.loads(line[6:])['device'])[:200]
                elif line.startswith('@batch'):
                    rec = json.loads(line[6:])
                    z = int(rec['z'])
                    if u.round:
                        lo, hi = int(rec['lo']), int(rec['hi'])
                        if u.ledger.z_at(hi) - u.ledger.z_at(lo) != z:
                            raise GrinderFault('the grinder reports %d subsets for prefix ranks '
                                               '%d..%d' % (z, lo, hi))
                    else:
                        self.zblocks += z
                elif line.startswith('@done'):
                    self.finished = True
            except (ValueError, KeyError, TypeError):
                raise GrinderFault('unreadable grinder record %r' % line[:120]) from None

    def run(self):
        u = self.unit
        with open(self._path('P.txt'), 'wb') as f:
            f.write(u.problem)
        # Upstream's CUDA grinder rewrites the problem path's extension to .txt before opening it.
        argv = [self.settings.grinder_path, '--problem', self._path('P.json'),
                '--hits', self._path('hits.txt'), '--seconds', str(u.grind_seconds)]
        if u.round:
            with open(self._path('queue.txt'), 'w') as f:
                f.write('%d %d\n' % (u.lo, u.hi))
            argv += ['--queue', self._path('queue.txt'), '--done', self._path('done.txt')]
        hits, done = _Tail(self._path('hits.txt')), _Tail(self._path('done.txt'))
        lines = queue.Queue()
        with open(self._path('stderr.txt'), 'wb') as err:
            proc = subprocess.Popen(argv, cwd=self.dir, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=err)
        reader = threading.Thread(target=_pump, args=(proc.stdout, lines), daemon=True)
        reader.start()
        deadline = time.monotonic() + u.grind_seconds + EXIT_GRACE_SECONDS
        try:
            while True:
                exited = proc.poll() is not None
                if exited:
                    reader.join()
                # The grinder flushes a batch's hits before its done record and its @batch line,
                # so reading the done file first never credits a range ahead of its hits.
                self._log(lines)
                if u.round:
                    self._done(done)
                self._hits(hits)
                if exited:
                    break
                if self.candidates or (u.round and self.covered()) or time.monotonic() > deadline:
                    self.stopped = True
                    _stop(proc)
                    continue
                time.sleep(POLL_SECONDS)
        finally:
            _stop(proc)
        if not self.stopped and proc.returncode != 0:
            with open(self._path('stderr.txt'), 'rb') as f:
                tail = f.read()[-300:].decode('utf-8', 'replace').strip()
            raise GrinderFault('the grinder exited with code %s: %s' % (proc.returncode, tail))
        if self.device is None:
            raise GrinderFault('the grinder did not report its device')
        if u.round:
            return self.covered()
        return not self.stopped and self.finished

    def trials(self):
        u = self.unit
        z = sum(u.ledger.z_at(hi) - u.ledger.z_at(lo) for lo, hi in self.done) if u.round \
            else self.zblocks
        return z * u.width


# ------------------------------------------------------------------------------------ output
def _echo(raw, settings):
    """The identifying fields of whatever arrived, so that an output names its request even
    when the job is refused. A field of the wrong type is echoed as null."""
    raw = raw if isinstance(raw, dict) else {}

    def small(v):
        return (isinstance(v, str) and len(v) <= 128) or _is_int(v)

    def text(k):
        v = raw.get(k)
        return v if isinstance(v, str) and len(v) <= 128 else None

    attempt, wr = raw.get('attempt'), raw.get('workRange')
    if not (isinstance(wr, dict) and len(wr) <= len(ROUND_RANGE_KEYS)
            and all(isinstance(k, str) and len(k) <= 32 and small(v) for k, v in wr.items())):
        wr = None
    echo = {'stage': text('stage'), 'manifestHash': text('manifestHash'),
            'attempt': attempt if _is_int(attempt) else None,
            'kernelCommit': settings.kernel_commit, 'searchVersion': SEARCH_VERSION,
            'workRange': wr, 'requestToken': text('requestToken'), 'inputSha256': None}
    start, count = (wr.get('start'), wr.get('count')) if wr else (None, None)
    named = (echo['requestToken'], echo['manifestHash'], echo['stage'], text('problemSha256'))
    if None not in named and isinstance(start, str) and _is_int(count) \
            and _is_int(attempt) and _is_int(raw.get('grindSeconds')):
        echo['inputSha256'] = input_sha256(raw)
    return echo


def _output(echo, settings, status, complete, candidates=(), trials=0, gate_hits=0, device=None):
    return dict(echo, status=status,
                checkpoint='range-complete' if complete else 'requires-verification-or-resume',
                candidates=list(candidates), verified=False, trials=trials, gateHits=gate_hits,
                grinderSha256=settings.grinder_sha256, device=device)


def _failed(echo, settings, reason):
    print('qsb-grinder: failed: %s' % reason, file=sys.stderr, flush=True)
    return dict(_output(echo, settings, 'failed', False), failure=reason)


def run_job(raw, settings, checker_factory=_gpu.HitChecker):
    """The worker output for one job input. Never raises: anything wrong is status "failed"."""
    echo = _echo(raw, settings)
    try:
        job = validate_input(raw, settings)
        with tempfile.TemporaryDirectory(prefix='qsb-grinder-') as directory:
            unit = Unit(job, settings, directory)
            checker = checker_factory(unit.packet, unit.prob, gate_bits=settings.gate_bits)
            search = Search(unit, settings, directory, checker)
            complete = search.run()
            return _output(echo, settings, 'completed' if complete else 'interrupted', complete,
                           search.candidates, search.trials(), checker.checked, search.device)
    except Rejected as e:
        return _failed(echo, settings, 'rejected: %s' % e)
    except Exception as e:
        return _failed(echo, settings, _brief(e))


# ------------------------------------------------------------------------------------ start-up
def file_sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def self_test(settings):
    """The binary is the one the image recorded, and it reports exactly the known hits of
    upstream's known-answer problems (`pqb.fleet.grinder_kat`). Raises if not."""
    got = file_sha256(settings.grinder_path)
    if got != settings.grinder_sha256:
        raise GrinderFault('the grinder binary is %s, not the %s this image recorded'
                           % (got, settings.grinder_sha256))
    kats = _fleet.grinder_kat()
    raw = b''
    with tempfile.TemporaryDirectory(prefix='qsb-grinder-kat-') as d:
        for name, body in _fleet.kat_files(kats).items():
            os.makedirs(os.path.dirname(os.path.join(d, name)), exist_ok=True)
            with open(os.path.join(d, name), 'wb') as f:
                f.write(body)
        for k, kat in enumerate(kats):
            kd = os.path.join(d, 'kat%d' % k)
            hits, done, log = (os.path.join(kd, n) for n in ('h.txt', 'd.txt', 'log.txt'))
            with open(log, 'wb') as out:
                proc = subprocess.Popen(
                    [settings.grinder_path, '--problem', os.path.join(kd, 'P.json'),
                     '--hits', hits, '--seconds', str(_fleet.KAT_SECONDS),
                     '--queue', os.path.join(kd, 'q.txt'), '--done', done],
                    cwd=kd, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)
            # The grinder waits for more queue until --seconds runs out: stop it once its done
            # file records the range's last prefix, as upstream's fleet does.
            tail, deadline = _Tail(done), time.monotonic() + _fleet.KAT_SECONDS + 30
            try:
                while proc.poll() is None and time.monotonic() < deadline:
                    if any(ln.split()[-1] == str(kat['hi']) for ln in tail.lines()):
                        break
                    time.sleep(0.1)
            finally:
                _stop(proc)
            raw += b'== kat %d 0\n' % k
            if os.path.exists(hits):
                with open(hits, 'rb') as f:
                    raw += f.read() + b'\n'
            with open(log, 'rb') as f:
                raw += b'== log %d 0\n' % k + f.read()[-300:] + b'\n'
    _fleet.check_kat(kats, 1, raw + b'== END\n')


def make_handler(settings):
    def handler(job):
        return run_job(job.get('input') if isinstance(job, dict) else None, settings)
    return handler


def main():
    settings = Settings.from_env()
    # A worker whose grinder fails the known-answer test exits before it asks for a job.
    self_test(settings)
    import runpod
    runpod.serverless.start({'handler': make_handler(settings)})


if __name__ == '__main__':
    main()
