"""Tests of the GPU worker's job logic. No GPU, Docker or `runpod` package is needed.

Run from the repository root, with upstream's `pqb` package importable (its checkout at the commit
in src/pqb-core/provenance.json, installed or on PYTHONPATH as <checkout>/pqb/src):

    python3 -m unittest discover -s worker/gpu/tests -v

With QSB_PQB_CHECKOUT=<checkout> and a C++ compiler, the tests also build upstream's grinder in
CPU-emulation mode (-DQG_EMU) and run real searches through the handler.
"""
import base64
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

import handler  # noqa: E402
from pqb import fleet, gpu, grind  # noqa: E402
from pqb.lock import Lock  # noqa: E402

COMMIT = 'ab' * 20
MANIFEST = 'cd' * 32
TOKEN = '0b7e2f0c-5a51-4c58-9d0e-3f1f6f6f2a10'
PIN_TX = ('02000000013333333333333333333333333333333333333333333333333333333333333333000000000000'
          '00008001905f01000000000016001433333333333333333333333333333333333333330065cd1d')

# A stand-in for the grinder: writes what its plan says, then exits or sleeps.
FAKE_GRINDER = r'''#!/usr/bin/env python3
import json, os, sys, time
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
with open(os.environ['FAKE_GRINDER_PLAN']) as f:
    plan = json.load(f)
with open(os.environ['FAKE_GRINDER_PLAN'] + '.ran', 'w') as f:
    json.dump(args, f)
with open(args['--hits'], 'w') as f:
    f.write(''.join(l + '\n' for l in plan.get('hits', [])))
if '--done' in args:
    with open(args['--done'], 'a') as f:
        f.write(''.join(l + '\n' for l in plan.get('done', [])))
for l in plan.get('stdout', []):
    print(l, flush=True)
time.sleep(plan.get('sleep', 0))
sys.exit(plan.get('exit', 0))
'''


def hit_line(packet, hit):
    """The grinder's line for a (nonce, variant, menu index, encoding, ladder) round hit."""
    nonce, var, j, enc, lad = hit
    n_live = len(packet.get('live_slots') or range(packet['table_n']))
    pos = grind.unrank_subset(nonce, n_live, packet['t'])
    return '%s %d %d %d %d' % (','.join(map(str, pos)), j, var, enc, lad + 1)


class FakeChecker:
    """A checker that calls chosen lines full solutions (real ones cannot be made on demand)."""
    solution_lines = None             # None: every line

    def __init__(self, packet, prob, gate_bits):
        self.packet, self.checked, self.solutions = packet, 0, []

    def check(self, line):
        self.checked += 1
        nonce = gpu.parse_hit(self.packet, line)[0]
        c = grind.Candidate(nonce, 0, 0, 0, 0, bytes(32), 0)
        if self.solution_lines is None or line in self.solution_lines:
            self.solutions.append(c)
        return c


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix='qsb-grinder-test-')
        cls.fake = os.path.join(cls.tmp, 'fake-grind')
        with open(cls.fake, 'w') as f:
            f.write(FAKE_GRINDER)
        os.chmod(cls.fake, os.stat(cls.fake).st_mode | stat.S_IXUSR)
        cls.plan = os.path.join(cls.tmp, 'plan.json')
        os.environ['FAKE_GRINDER_PLAN'] = cls.plan
        cls.kats = fleet.grinder_kat()
        lock = Lock.new('PQB', seed=bytes(range(7, 39)))
        cls.pin_packet = next(p for p in grind.packets_for_lock(lock, PIN_TX)
                              if p['kind'] == 'pinning')

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def settings(self, grinder=None, gate_bits=fleet.KAT_GATE):
        grinder = grinder or self.fake
        return handler.Settings(COMMIT, grinder, handler.file_sha256(grinder), gate_bits)

    def plan_is(self, **plan):
        with open(self.plan, 'w') as f:
            json.dump(plan, f)
        if os.path.exists(self.plan + '.ran'):
            os.remove(self.plan + '.ran')

    def ran(self):
        return os.path.exists(self.plan + '.ran')

    def job(self, packet, stage, work_range, gate_bits=fleet.KAT_GATE, attempt=3, seconds=20):
        txt = gpu.problem_txt(gpu.problem_from_packet(packet, gate_bits=gate_bits)).encode()
        return {'protocol': 'pqb-v1', 'searchVersion': 'pqb-grinder-v1', 'kernelCommit': COMMIT,
                'manifestHash': MANIFEST, 'stage': stage, 'attempt': attempt,
                'workRange': work_range, 'requestToken': TOKEN, 'grindSeconds': seconds,
                'packetJson': json.dumps(packet.raw),
                'problemBase64': base64.b64encode(txt).decode(),
                'problemSha256': hashlib.sha256(txt).hexdigest()}

    def round_job(self, k=0, lo=None, hi=None, **kw):
        kat = self.kats[k]
        lo = kat['lo'] if lo is None else lo
        hi = kat['hi'] if hi is None else hi
        led = fleet.RoundLedger(kat['prob']['n_slots'], kat['prob']['t'], chunks=1)
        wr = {'version': 'pqb-grinder-v1', 'start': str(led.z_at(lo)),
              'count': led.z_at(hi) - led.z_at(lo), 'prefixStart': str(lo), 'prefixCount': hi - lo}
        return self.job(kat['packet'], 'round%d' % k, wr, **kw)

    def pin_job(self, attempt=5, **kw):
        wr = {'version': 'pqb-grinder-v1', 'start': str(attempt), 'count': 1}
        return self.job(self.pin_packet, 'pinning', wr, attempt=attempt, **kw)

    def lines(self, k=0):
        kat = self.kats[k]
        return sorted(hit_line(kat['packet'], h) for h in kat['want'])

    def round_stdout(self, k=0, z=240):
        kat = self.kats[k]
        return ['@space {"prefixes": 1}', '@setup {"t_s": 0.1, "device": "Test GPU"}',
                '@batch {"z": %d, "gpu_ms": 1, "wall_ms": 1, "hits": 1, "lo": %d, "hi": %d}'
                % (z, kat['lo'], kat['hi']), '@done {"zblocks": %d, "elapsed_s": 1}' % z]

    def assert_failed(self, out, ran=False):
        self.assertEqual(out['status'], 'failed', out)
        self.assertEqual(out['checkpoint'], 'requires-verification-or-resume')
        self.assertEqual((out['candidates'], out['trials'], out['gateHits'], out['verified']),
                         ([], 0, 0, False))
        self.assertNotIn('error', out)
        self.assertEqual(self.ran(), ran)


class RoundTests(Base):
    def test_complete_range(self):
        for k, width in ((0, 192), (1, 64)):
            kat = self.kats[k]
            self.plan_is(hits=self.lines(k), done=['%d %d' % (kat['lo'], kat['hi'])],
                         stdout=self.round_stdout(k))
            job = self.round_job(k)
            out = handler.run_job(job, self.settings())
            self.assertEqual(out, {
                'status': 'completed', 'checkpoint': 'range-complete', 'stage': 'round%d' % k,
                'manifestHash': MANIFEST, 'attempt': 3, 'kernelCommit': COMMIT,
                'searchVersion': 'pqb-grinder-v1', 'workRange': job['workRange'],
                'requestToken': TOKEN, 'inputSha256': handler.input_sha256(job), 'candidates': [],
                'verified': False, 'trials': 240 * width, 'gateHits': len(kat['want']),
                'grinderSha256': handler.file_sha256(self.fake), 'device': 'Test GPU'})
            with open(self.plan + '.ran') as f:
                args = json.load(f)
            self.assertEqual(args['--seconds'], '20')
            self.assertEqual(set(args), {'--problem', '--hits', '--seconds', '--queue', '--done'})

    def test_done_file_short_of_the_range(self):
        kat = self.kats[0]
        self.plan_is(hits=[], done=['%d %d' % (kat['lo'], kat['hi'] - 1)],
                     stdout=self.round_stdout()[:2])
        out = handler.run_job(self.round_job(), self.settings())
        self.assertEqual((out['status'], out['checkpoint']),
                         ('interrupted', 'requires-verification-or-resume'))
        led = fleet.RoundLedger(kat['prob']['n_slots'], kat['prob']['t'], chunks=1)
        self.assertEqual(out['trials'],
                         (led.z_at(kat['hi'] - 1) - led.z_at(kat['lo'])) * 192)

    def test_done_records_in_pieces_cover_the_range(self):
        kat = self.kats[0]
        mid = kat['lo'] + 50
        self.plan_is(hits=self.lines(), stdout=self.round_stdout()[:2],
                     done=['%d %d' % (mid, kat['hi']), '%d %d' % (kat['lo'], mid)])
        out = handler.run_job(self.round_job(), self.settings())
        self.assertEqual((out['status'], out['trials']), ('completed', 240 * 192))

    def test_covered_range_stops_a_waiting_grinder(self):
        kat = self.kats[0]
        self.plan_is(hits=self.lines(), done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout()[:3], sleep=60)
        t = time.monotonic()
        out = handler.run_job(self.round_job(), self.settings())
        self.assertLess(time.monotonic() - t, 15)
        self.assertEqual((out['status'], out['checkpoint']), ('completed', 'range-complete'))

    def test_lost_batch(self):
        kat = self.kats[0]
        self.plan_is(hits=self.lines(), done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout()[:2] + ['@lost {"why": "overflow", "z": 9}'])
        out = handler.run_job(self.round_job(), self.settings())
        self.assert_failed(out, ran=True)
        self.assertIn('lost', out['failure'])

    def test_hit_that_does_not_reproduce(self):
        kat = self.kats[0]
        good = self.lines()
        pos, j, rid, enc, lvl = good[0].split()
        bad = next(line for line in ('%s %d %s %s %s' % (pos, x, rid, enc, lvl)
                                     for x in range(16)) if line not in good)
        self.plan_is(hits=good[:5] + [bad], done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout())
        out = handler.run_job(self.round_job(), self.settings())
        self.assert_failed(out, ran=True)
        self.assertIn('HitMismatch', out['failure'])

    def test_unparsable_hit(self):
        kat = self.kats[0]
        self.plan_is(hits=['not a hit'], done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout())
        self.assert_failed(handler.run_job(self.round_job(), self.settings()), ran=True)

    def test_hit_outside_the_assigned_range(self):
        kat = self.kats[0]
        hi = kat['lo'] + 1
        self.plan_is(hits=self.lines(), done=['%d %d' % (kat['lo'], hi)],
                     stdout=self.round_stdout()[:2])
        out = handler.run_job(self.round_job(hi=hi), self.settings())
        self.assert_failed(out, ran=True)
        self.assertIn('outside the assigned range', out['failure'])

    def test_done_record_outside_the_assigned_range(self):
        kat = self.kats[0]
        self.plan_is(done=['%d %d' % (kat['lo'] - 1, kat['hi'])], stdout=self.round_stdout()[:2])
        self.assert_failed(handler.run_job(self.round_job(), self.settings()), ran=True)

    def test_batch_with_the_wrong_subset_count(self):
        kat = self.kats[0]
        self.plan_is(done=['%d %d' % (kat['lo'], kat['hi'])], stdout=self.round_stdout(z=239))
        self.assert_failed(handler.run_job(self.round_job(), self.settings()), ran=True)

    def test_grinder_error_exit(self):
        kat = self.kats[0]
        self.plan_is(hits=self.lines(), done=['%d %d' % (kat['lo'], kat['hi'] - 1)],
                     stdout=self.round_stdout()[:2], exit=5)
        out = handler.run_job(self.round_job(), self.settings())
        self.assert_failed(out, ran=True)
        self.assertIn('code 5', out['failure'])

    def test_no_setup_record(self):
        kat = self.kats[0]
        self.plan_is(done=['%d %d' % (kat['lo'], kat['hi'])])
        self.assert_failed(handler.run_job(self.round_job(), self.settings()), ran=True)

    def test_first_full_solution_stops_the_grinder(self):
        lines = self.lines()

        class Checker(FakeChecker):
            solution_lines = {lines[3]}
        self.plan_is(hits=lines[:10], stdout=self.round_stdout()[:2], sleep=60)
        t = time.monotonic()
        out = handler.run_job(self.round_job(), self.settings(), checker_factory=Checker)
        self.assertLess(time.monotonic() - t, 15)
        self.assertEqual((out['status'], out['checkpoint']),
                         ('interrupted', 'requires-verification-or-resume'))
        self.assertEqual(out['candidates'], [lines[3]])
        self.assertEqual((out['gateHits'], out['verified']), (10, False))

    def test_solution_in_a_finished_range(self):
        kat, lines = self.kats[0], self.lines()

        class Checker(FakeChecker):
            solution_lines = {lines[0]}
        self.plan_is(hits=lines, done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout())
        out = handler.run_job(self.round_job(), self.settings(), checker_factory=Checker)
        self.assertEqual((out['status'], out['checkpoint'], out['candidates']),
                         ('completed', 'range-complete', [lines[0]]))

    def test_at_most_32_candidates(self):
        lines = self.lines()
        self.assertGreater(len(lines), 32)
        self.plan_is(hits=lines, stdout=self.round_stdout()[:2], sleep=60)
        out = handler.run_job(self.round_job(), self.settings(), checker_factory=FakeChecker)
        self.assertEqual(out['candidates'], lines[:32])
        self.assertEqual(out['gateHits'], len(lines))


class PinningTests(Base):
    STDOUT = ['@setup {"t_s": 0.1, "device": "Test GPU"}',
              '@batch {"z": 65536, "gpu_ms": 1, "wall_ms": 1, "hits": 0}',
              '@batch {"z": 4096, "gpu_ms": 1, "wall_ms": 1, "hits": 0}']

    def test_unit_that_runs_to_its_end(self):
        self.plan_is(stdout=self.STDOUT + ['@done {"zblocks": 69632, "elapsed_s": 1}'])
        job = self.pin_job(seconds=300)
        out = handler.run_job(job, self.settings())
        self.assertEqual((out['status'], out['checkpoint']), ('completed', 'range-complete'))
        self.assertEqual((out['trials'], out['gateHits'], out['candidates']),
                         (69632 * 72, 0, []))
        self.assertEqual(out['workRange'], {'version': 'pqb-grinder-v1', 'start': '5', 'count': 1})
        with open(self.plan + '.ran') as f:
            args = json.load(f)
        self.assertEqual(set(args), {'--problem', '--hits', '--seconds'})
        self.assertEqual(args['--seconds'], '300')

    def test_unit_without_a_done_record(self):
        self.plan_is(stdout=self.STDOUT)
        out = handler.run_job(self.pin_job(), self.settings())
        self.assertEqual((out['status'], out['checkpoint']),
                         ('interrupted', 'requires-verification-or-resume'))
        self.assertEqual(out['trials'], 69632 * 72)

    def test_grinder_past_its_seconds_is_stopped(self):
        self.plan_is(stdout=self.STDOUT, sleep=60)
        grace, handler.EXIT_GRACE_SECONDS = handler.EXIT_GRACE_SECONDS, 1
        try:
            t = time.monotonic()
            out = handler.run_job(self.pin_job(seconds=1), self.settings())
        finally:
            handler.EXIT_GRACE_SECONDS = grace
        self.assertLess(time.monotonic() - t, 15)
        self.assertEqual(out['status'], 'interrupted')

    def test_hit_outside_the_usable_nonces(self):
        self.plan_is(hits=['1 2 0 0 0 1'], stdout=self.STDOUT)
        self.assert_failed(handler.run_job(self.pin_job(), self.settings()), ran=True)

    def test_range_must_be_the_unit_counter(self):
        for wr in ({'version': 'pqb-grinder-v1', 'start': '4', 'count': 1},
                   {'version': 'pqb-grinder-v1', 'start': '5', 'count': 2},
                   {'version': 'pqb-grinder-v1', 'start': 5, 'count': 1},
                   {'version': 'pqb-grinder-v1', 'start': '5', 'count': 1, 'prefixStart': '0',
                    'prefixCount': 1}):
            self.plan_is()
            job = self.pin_job()
            job['workRange'] = wr
            self.assert_failed(handler.run_job(job, self.settings()))


class InputTests(Base):
    def rejected(self, job):
        self.plan_is()
        out = handler.run_job(job, self.settings())
        self.assert_failed(out)
        self.assertTrue(out['failure'].startswith('rejected: '), out['failure'])
        return out

    def test_input_sha256(self):
        job = self.round_job()
        wr = job['workRange']
        text = '%s\n%s\nround0\n3\n%s\n%s\n%d\n20' % (TOKEN, MANIFEST, job['problemSha256'],
                                                      wr['start'], wr['count'])
        self.assertEqual(handler.input_sha256(job), hashlib.sha256(text.encode()).hexdigest())

    def test_not_an_object(self):
        for raw in (None, [], 'x', 3):
            out = self.rejected(raw)
            self.assertIsNone(out['requestToken'])
            self.assertIsNone(out['inputSha256'])

    def test_missing_and_unknown_fields(self):
        for k in sorted(handler.INPUT_KEYS):
            job = self.round_job()
            del job[k]
            self.rejected(job)
        job = self.round_job()
        job['seconds'] = 5
        out = self.rejected(job)
        self.assertEqual((out['requestToken'], out['inputSha256'], out['workRange']),
                         (TOKEN, handler.input_sha256(job), job['workRange']))
        job['workRange']['start'] = 7
        job['attempt'] = '3'
        out = self.rejected(job)
        self.assertEqual((out['inputSha256'], out['attempt'], out['requestToken']),
                         (None, None, TOKEN))

    def test_bad_values(self):
        bad = {
            'protocol': ['qsb-v1', None],
            'searchVersion': ['pqb-ranked-v2', 1],
            'kernelCommit': ['ef' * 20, COMMIT.upper(), None],
            'manifestHash': ['cd' * 31, 'CD' * 32, 7],
            'stage': ['round2', 'pin', 0, ['round0']],
            'attempt': [-1, '3', 3.0, True, 1 << 53],
            'requestToken': ['', TOKEN.upper(), TOKEN + '0', 5],
            'grindSeconds': [0, 361, '20', 20.0, True, None],
            'packetJson': ['', '{', '[]', '{"pqb_packet": 1}', 5, ' ' * ((1 << 20) + 1)],
            'problemBase64': ['', '!!!!', 5],
            'problemSha256': ['00' * 32, 'zz' * 32, None],
            'workRange': [None, [], {}],
        }
        self.assertEqual(set(bad), set(handler.INPUT_KEYS))
        for k, values in bad.items():
            for v in values:
                job = self.round_job()
                job[k] = v
                with self.subTest(field=k, value=repr(v)[:40]):
                    self.rejected(job)

    def test_bad_round_ranges(self):
        good = self.round_job()['workRange']
        for change in ({'version': 'pqb-ranked-v2'}, {'start': int(good['start'])},
                       {'start': '0' + good['start']}, {'start': str(int(good['start']) + 1)},
                       {'count': good['count'] + 1}, {'count': str(good['count'])}, {'count': 0},
                       {'prefixStart': int(good['prefixStart'])}, {'prefixCount': 0},
                       {'prefixCount': good['prefixCount'] + 1}, {'prefixCount': True},
                       {'sequence': 1}):
            job = self.round_job()
            job['workRange'] = dict(good, **change)
            with self.subTest(change=change):
                self.rejected(job)

    def test_stage_must_match_the_packet(self):
        job = self.round_job(0)
        job['stage'] = 'round1'
        self.rejected(job)
        job = self.round_job(0)
        job['stage'] = 'pinning'
        job['workRange'] = {'version': 'pqb-grinder-v1', 'start': '3', 'count': 1}
        self.rejected(job)

    def test_problem_that_the_packet_does_not_derive(self):
        job = self.round_job()
        txt = base64.b64decode(job['problemBase64']).replace(b'gate_bits 8', b'gate_bits 7')
        job['problemBase64'] = base64.b64encode(txt).decode()
        job['problemSha256'] = hashlib.sha256(txt).hexdigest()
        out = self.rejected(job)
        self.assertIn('not the one the packet derives', out['failure'])
        self.assertEqual(out['requestToken'], TOKEN)
        self.assertEqual(out['inputSha256'], handler.input_sha256(job))

    def test_problem_of_another_packet(self):
        job, other = self.round_job(0), self.round_job(1)
        job['packetJson'] = other['packetJson']
        self.rejected(job)

    def test_problem_sha256_must_match_the_bytes(self):
        job = self.round_job()
        job['problemSha256'] = self.round_job(1)['problemSha256']
        self.rejected(job)

    def test_packet_integers_as_decimal_strings(self):
        kat = self.kats[0]
        raw = json.loads(json.dumps(kat['packet'].raw))
        self.assertIsInstance(raw['menu']['r_inv'], int)
        raw['menu']['r_inv'] = str(raw['menu']['r_inv'])
        raw['nonce_space'] = str(raw['nonce_space'])
        job = self.round_job()
        job['packetJson'] = json.dumps(raw)
        self.plan_is(hits=self.lines(), done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout())
        out = handler.run_job(job, self.settings())
        self.assertEqual((out['status'], out['gateHits']), ('completed', len(kat['want'])))

    def test_handler_takes_the_input_of_a_runpod_job(self):
        kat = self.kats[0]
        self.plan_is(hits=self.lines(), done=['%d %d' % (kat['lo'], kat['hi'])],
                     stdout=self.round_stdout())
        run = handler.make_handler(self.settings())
        self.assertEqual(run({'id': 'x', 'input': self.round_job()})['status'], 'completed')
        self.assertEqual(run({'id': 'x'})['status'], 'failed')


class StartupTests(Base):
    def test_settings_from_env(self):
        digest = os.path.join(self.tmp, 'grind.sha256')
        with open(digest, 'w') as f:
            f.write('12' * 32 + '\n')
        s = handler.Settings.from_env({'QSB_PQB_COMMIT': COMMIT, 'QSB_GRINDER_BIN': '/x/grind',
                                       'QSB_GRINDER_SHA256_FILE': digest})
        self.assertEqual((s.kernel_commit, s.grinder_path, s.grinder_sha256, s.gate_bits),
                         (COMMIT, '/x/grind', '12' * 32, gpu.DEFAULT_GATE_BITS))
        with self.assertRaises(ValueError):
            handler.Settings('e99da3d', '/x/grind', '12' * 32)
        with self.assertRaises(ValueError):
            handler.Settings(COMMIT, '/x/grind', 'abc')

    def test_self_test_refuses_another_binary(self):
        s = handler.Settings(COMMIT, self.fake, '12' * 32)
        self.plan_is()
        with self.assertRaises(handler.GrinderFault):
            handler.self_test(s)
        self.assertFalse(self.ran())

    def test_self_test_refuses_a_grinder_without_the_known_hits(self):
        self.plan_is(stdout=['@setup {"device": "Test GPU"}'])
        with self.assertRaisesRegex(Exception, 'self-test failed'):
            handler.self_test(self.settings())

    def test_self_test_refuses_a_grinder_with_one_hit_missing(self):
        kat = self.kats[0]
        self.plan_is(hits=self.lines()[1:], done=['%d %d' % (kat['lo'], kat['hi'])])
        with self.assertRaisesRegex(Exception, 'self-test failed'):
            handler.self_test(self.settings())


def emulated_grinder(directory):
    """Upstream's grind.cu built as plain C++ (-DQG_EMU), or None when that is not possible here."""
    checkout, cxx = os.environ.get('QSB_PQB_CHECKOUT'), shutil.which('c++')
    if not checkout or not cxx:
        return None
    out = os.path.join(directory, 'grind-emu')
    subprocess.run([cxx, '-O2', '-std=c++17', '-DQG_EMU', '-x', 'c++',
                    os.path.join(checkout, 'grinder', 'grind.cu'), '-o', out, '-lpthread'],
                   check=True, cwd=directory)
    return out


class EmulatedGrinderTests(Base):
    """Real searches: upstream's kernels on the CPU, driven through the handler."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.emu = emulated_grinder(cls.tmp)
        if cls.emu is None:
            raise unittest.SkipTest('needs QSB_PQB_CHECKOUT and a C++ compiler')

    def test_self_test(self):
        handler.self_test(self.settings(self.emu))

    def test_rounds(self):
        for k, width in ((0, 192), (1, 64)):
            kat = self.kats[k]
            t = time.monotonic()
            out = handler.run_job(self.round_job(k), self.settings(self.emu))
            self.assertLess(time.monotonic() - t, 15)
            self.assertEqual((out['status'], out['checkpoint']), ('completed', 'range-complete'))
            self.assertEqual((out['trials'], out['gateHits']), (240 * width, len(kat['want'])))
            self.assertEqual((out['device'], out['candidates']), ('cpu-emulation', []))

    def test_round_out_of_time(self):
        kat = self.kats[0]
        out = handler.run_job(self.round_job(lo=kat['lo'] - 3000000, gate_bits=16, seconds=2),
                              self.settings(self.emu, gate_bits=16))
        self.assertEqual((out['status'], out['checkpoint']),
                         ('interrupted', 'requires-verification-or-resume'))
        self.assertGreater(out['trials'], 0)
        self.assertGreater(out['gateHits'], 0)

    def test_pinning(self):
        out = handler.run_job(self.pin_job(gate_bits=16, seconds=3),
                              self.settings(self.emu, gate_bits=16))
        self.assertEqual((out['status'], out['checkpoint']), ('completed', 'range-complete'))
        self.assertEqual(out['trials'] % 72, 0)
        self.assertGreater(out['trials'], 0)
        self.assertGreater(out['gateHits'], 0)
        self.assertEqual((out['device'], out['candidates']), ('cpu-emulation', []))


if __name__ == '__main__':
    unittest.main()
