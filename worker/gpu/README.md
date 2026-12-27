# GPU worker

The image a Runpod serverless endpoint runs for the PQB search: upstream's CUDA grinder from
[fireblocks-labs/pqb](https://github.com/fireblocks-labs/pqb), behind a Python handler that runs
one unit of work per job. Search contract: `pqb-grinder-v1` (`contracts/pqb-grinder-v1.json`).

Everything a job carries is public. QSB puts no key or credential in the image or in the
endpoint's environment, and the grinder writes only in a temporary directory and uses no network.
The Runpod SDK in the worker does: Runpod injects `RUNPOD_AI_API_KEY`, a key it issues to the
worker, with the job URLs `RUNPOD_WEBHOOK_GET_JOB`, `RUNPOD_WEBHOOK_PING` and
`RUNPOD_WEBHOOK_POST_OUTPUT`, and the SDK uses them to fetch each job, report that the worker is
alive and return the output to Runpod (`runpod` 2.4.0, `runpod/serverless/modules/rp_job.py`,
`rp_ping.py`, `rp_http.py`). That key belongs to Runpod's job protocol; the handler never reads it.

| file | what |
|---|---|
| `handler.py` | the Runpod handler and the job logic (`run_job`) |
| `shipped_grinder.py` | build step: takes the grinder binary through `pqb.grinderbin.shipped` |
| `Dockerfile` | the image |
| `build-image.sh` | the build both workflows run: resolves the base images to digests and builds from them |
| `requirements.in` | the Python packages the image installs, by version |
| `requirements.txt` | generated from `requirements.in`: every package, transitive ones included, by version and hash |
| `tests/` | tests of the job logic, with a stand-in grinder and with the real one in CPU emulation |

## What the image contains and how it is pinned

The only pqb pin is `commit` in `src/pqb-core/provenance.json`. `build-image.sh` reads it and
passes it as the `PQB_COMMIT` build argument; no pqb commit and no digest of the binary or of a
base image is written in this directory.

The build:

1. fetches `fireblocks-labs/pqb` by that commit SHA and checks that `git rev-parse HEAD` is it;
2. installs every Python package from `requirements.txt` as a wheel whose hash it lists
   (`pip install --require-hashes --only-binary :all:`): the Runpod SDK and its dependencies,
   upstream's `coincurve` pin, and the `setuptools` and `wheel` releases `requirements.in` pins
   as the build backend. It then builds upstream's `pqbitcoin` package from that tree with that
   backend and no index (`--no-deps --no-build-isolation --no-index`), so nothing is installed
   without a hash;
3. takes the grinder binary from `grinder/bin/` through `pqb.grinderbin.shipped`, which returns
   it only when the grinder sources have the digest upstream pinned and the binary has the sha256
   upstream pinned for them. If it returns nothing, or the runtime image is not the one upstream
   runs the grinder in (`pqb.grinderbin.DEFAULT_IMAGE`), the build fails;
4. writes the binary's sha256 beside it (`/opt/qsb/grind.sha256`), sets `QSB_PQB_COMMIT` and
   labels the image `io.starknet-innovation.qsb.pqb-commit` with the same commit;
5. copies upstream's `LICENSE` and `THIRD_PARTY_NOTICES.md` from the same checkout to
   `/opt/qsb/licenses/pqb/`, so the binary and the `pqbitcoin` package ship with them;
6. in the runtime stage, builds upstream's known-answer problems (`pqb.fleet.grinder_kat`) with the
   image's own interpreter, on the CPU. The worker's start-up self-test builds the same problems
   before it runs the grinder, and they need every hash pqb uses, RIPEMD-160 included, from that
   interpreter's OpenSSL. An interpreter that lacks one fails the build instead of every worker.

The runtime stage is `nvidia/cuda:12.6.3-base-ubuntu22.04` and runs as a non-root user. The build
stage is `ubuntu:22.04`. `build-image.sh` resolves both tags to their digests when it runs, builds
from those digests, and records them in the image's labels: the build stage's in
`io.starknet-innovation.qsb.build-base`, the runtime's in `org.opencontainers.image.base.name`.

The venv's interpreter is CPython 3.12.16 from
[python-build-standalone](https://github.com/astral-sh/python-build-standalone) release `20261201`
(`install_only_stripped`, linux x86_64). The build checks the archive against `PYTHON_SHA256`,
pinned in the Dockerfile from that release's `SHA256SUMS`, and copies the interpreter into the runtime stage with the venv. Ubuntu 22.04's
`python3` is 3.10, and the patched `dnspython` pin requires 3.11 or newer.

`.github/workflows/grinder-image.yml` builds for `linux/amd64`, pushes
`ghcr.io/starknet-innovation/qsb-app-grinder` under a tag unique to the run
(`<pqb commit>-<run id>-<run attempt>`), checks that the registry serves the digest buildx reported
under that tag, attests its build provenance by that digest, and prints
the image reference `ghcr.io/starknet-innovation/qsb-app-grinder@sha256:...`, the pqb commit and
both resolved base images in the job summary. A deployment sets the reference as `grinder_image`
(`QSB_GRINDER_IMAGE`) and the commit as `grinder_commit` (`QSB_GRINDER_COMMIT`). An operator
[dispatches publication from `main`](../../docs/operator/GRINDER.md#worker-image) with
`legal_clearance_confirmed=true` after legal review clears redistribution. Pull requests
that change this directory, the provenance pin or the publication workflow run the same
build without pushing it.

A `starknet-innovation` organization administrator makes the package public after its
first push. Runpod pulls the public image from GHCR without a registry credential. The
coordinator requires the endpoint's `registry` to be unset.

### Python dependencies

`requirements.in` names the packages by version: the Runpod SDK, upstream's `coincurve` pin,
`setuptools` and `wheel` for the build backend, and `dnspython`. `setuptools` and `wheel` are
ahead of the pins in upstream's `pqb/pyproject.toml`; the install uses the releases already in
the environment. `dnspython` is pinned at 2.9.2 because `email-validator` accepts 2.8.0 and a
regeneration would keep that release without the pin. `requirements.txt` is generated from it for
the image's Python (3.12) on linux/amd64, against the Ubuntu 22.04 platform. After changing
`requirements.in`, or to take newer transitive versions, regenerate it from the repository root
with [uv](https://docs.astral.sh/uv/) and review the diff:

```console
$ uv pip compile worker/gpu/requirements.in --generate-hashes --only-binary :all: \
    --python-version 3.12 --python-platform x86_64-manylinux_2_35 -o worker/gpu/requirements.txt
```

When the pqb pin changes, check upstream's `pqb/pyproject.toml` first. Its `coincurve` pin
belongs in `requirements.in`. Keep `setuptools` and `wheel` on patched releases that can still
build that checkout.

## Start-up

Before it asks Runpod for a job, a worker:

- checks that the grinder binary has the sha256 the image recorded;
- runs upstream's known-answer self-test (`pqb.fleet.grinder_kat`, checked by
  `pqb.fleet.check_kat`): the grinder must report exactly the known hits of one problem per round
  kernel.

If either fails the process exits, so the worker never takes a job. This runs once per cold
start, outside any job's execution time. Runpod bills worker start-up and idle seconds apart from
job execution time; the endpoint's initialization and idle timeouts bound them
([GPU capacity and spend](../../docs/operator/OPERATIONAL-RUNBOOK.md#gpu-capacity-and-spend)).

## Job input

```
{ protocol: "pqb-v1", searchVersion: "pqb-grinder-v1", kernelCommit: <the image's pqb commit>,
  manifestHash: <64 hex>, stage: "pinning" | "round0" | "round1", attempt: <int>,
  workRange: <see below>, requestToken: <lowercase uuid>, grindSeconds: <int, 1..360>,
  packetJson: <the work packet, as upstream's `pqb grind export` writes it>,
  problemBase64: <base64 of the line-format P.txt>, problemSha256: <64 hex> }
```

- Rounds: `workRange = { version, start, count, prefixStart, prefixCount }`. `prefixStart`
  (decimal string) and `prefixCount` are the prefix ranks to search; `start` (decimal string) and
  `count` are the subset ranks those prefixes cover.
- Pinning: `workRange = { version, start: String(attempt), count: 1 }`, a unit counter. The
  grinder draws pinning nonces at random.
- `grindSeconds` is the grinder's `--seconds`. The worker has no time budget of its own.
- `packetJson` must be a packet layout upstream reads (`pqb_packet` 2 or 3). Its large integers
  may be JSON numbers or decimal strings.

A job is refused, without running the grinder, when a field is missing, unknown, of the wrong
type or out of bounds; when `protocol`, `searchVersion` or `kernelCommit` is not the image's;
when `problemSha256` is not the sha256 of the supplied problem; when the problem upstream's
`pqb.gpu.problem_from_packet` and `problem_txt` derive from the packet is not byte for byte the
supplied one; when the packet is not a problem of the named stage; or when a round's `workRange`
is outside the round or its subset ranks do not match its prefix ranks.

## Job output

```
{ status: "completed" | "interrupted" | "failed",
  checkpoint: "range-complete" | "requires-verification-or-resume",
  stage, manifestHash, attempt, kernelCommit, searchVersion, workRange, requestToken,
  inputSha256, candidates: [<hit line>, ...], verified: false, trials, gateHits,
  grinderSha256, device }
```

- `inputSha256` is the sha256 of `requestToken`, `manifestHash`, `stage`, `attempt`,
  `problemSha256`, `workRange.start`, `workRange.count` and `grindSeconds`, joined with `"\n"`.
- `candidates` holds at most 32 hit lines, only those `pqb.gpu.HitChecker` classes as full
  solutions. `verified` is always `false`: the coordinator verifies every candidate itself.
- `trials` is the number of nonces searched times the problem's trials per nonce
  (`K * npts * nenc * H`). For a round the nonces are the subsets of the prefix ranges the
  grinder's done file records; for pinning they are the z-blocks of its `@batch` lines.
- `gateHits` is the number of hit lines re-derived. `device` is the GPU name from the grinder's
  `@setup` line. `grinderSha256` is the sha256 of the binary.
- A `failed` output also has `failure`, a short reason, and reports no candidates and zero
  `trials` and `gateHits`. The identifying fields are echoed when they have the right type, and
  are `null` otherwise.

How a job ends:

| what happened | status | checkpoint |
|---|---|---|
| round: the done file covers the whole prefix range | `completed` | `range-complete` |
| round: the grinder ended at `grindSeconds` with part of the range not done | `interrupted` | `requires-verification-or-resume` |
| pinning: the grinder ran its `grindSeconds` and exited with code 0 | `completed` | `range-complete` |
| a full solution was found before the unit ended | `interrupted` | `requires-verification-or-resume` |
| a hit does not reproduce, or is outside the round's assigned range | `failed` | `requires-verification-or-resume` |
| the grinder printed `@lost`, exited with an error, or wrote a done record or `@batch` line that does not fit the range | `failed` | `requires-verification-or-resume` |

The worker reads the hits file while the grinder runs and passes every line through
`HitChecker.check`. It stops the grinder at the first full solution, and when a round's done file
covers the whole range: the grinder otherwise waits for more queue until `--seconds` runs out. A
grinder that has not exited 15 seconds after `grindSeconds` is stopped and the unit is
`interrupted`.

## Tests

The tests need Python 3.12 and upstream's `pqb` package at the pinned commit: no GPU, no Docker,
and no `runpod` package, though the pull-request workflow installs the whole of `requirements.txt`
by hash, as the image does, then `pqb` with `--no-deps`. The workflow's Ubuntu 24.04 runner
provides Python 3.12. From the repository root:

```console
$ commit=$(jq -r .commit src/pqb-core/provenance.json)
$ git init -q /tmp/pqb && git -C /tmp/pqb fetch -q --depth 1 https://github.com/fireblocks-labs/pqb "$commit"
$ git -C /tmp/pqb checkout -q --detach FETCH_HEAD
$ python3 -m venv /tmp/pqb-venv
$ /tmp/pqb-venv/bin/pip install --require-hashes --only-binary :all: -r worker/gpu/requirements.txt
$ /tmp/pqb-venv/bin/pip install --no-deps --no-build-isolation --no-index /tmp/pqb/pqb
$ QSB_PQB_CHECKOUT=/tmp/pqb /tmp/pqb-venv/bin/python -m unittest discover -s worker/gpu/tests -v
```

Most tests drive `run_job` with a stand-in grinder script and real packets, problems and hit
lines from upstream's known-answer problems. With `QSB_PQB_CHECKOUT` set and a C++ compiler on
`PATH`, `EmulatedGrinderTests` also builds upstream's `grind.cu` as plain C++ (`-DQG_EMU`, every
kernel on the CPU) and runs the self-test, both round kernels and a pinning unit through the
handler; without them those tests are skipped. The pull-request workflow runs all of them.
