# The qsb-app GPU worker: upstream's pqb grinder behind a Runpod serverless handler.
# Build context: this directory. worker/gpu/build-image.sh passes PQB_COMMIT, from
# src/pqb-core/provenance.json, and BUILD_BASE and RUNTIME_BASE: the two images below resolved to
# their digests at build time, which the image records in its labels.
# The image upstream runs its grinder in (pqb.grinderbin.DEFAULT_IMAGE; shipped_grinder.py checks it).
ARG RUNTIME_IMAGE=nvidia/cuda:12.6.3-base-ubuntu22.04
# Same Ubuntu release as the runtime image. The venv uses the standalone CPython installed
# below; the runtime stage copies that interpreter in with the venv.
ARG BUILD_IMAGE=ubuntu:22.04
ARG BUILD_BASE=${BUILD_IMAGE}
ARG RUNTIME_BASE=${RUNTIME_IMAGE}

FROM ${BUILD_BASE} AS build
ARG PQB_COMMIT
ARG RUNTIME_IMAGE
# python-build-standalone, install_only_stripped. Ubuntu 22.04's python3 is 3.10; the patched
# dependency set needs 3.12. The checksum is that release's SHA256SUMS line for this archive.
ARG PYTHON_RELEASE=20261201
ARG PYTHON_TARBALL=cpython-3.12.16+20261201-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz
ENV DEBIAN_FRONTEND=noninteractive PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/${PYTHON_TARBALL}" -o /tmp/python.tar.gz \
    && curl -fsSL "https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/SHA256SUMS" -o /tmp/SHA256SUMS \
    && grep -F "  ${PYTHON_TARBALL}" /tmp/SHA256SUMS > /tmp/python.sumline \
    && test "$(grep -c . /tmp/python.sumline)" = 1 \
    && cut -d' ' -f1 /tmp/python.sumline | grep -Eqx '[0-9a-f]{64}' \
    && printf '%s  /tmp/python.tar.gz\n' "$(cut -d' ' -f1 /tmp/python.sumline)" > /tmp/python.sha256 \
    && sha256sum -c /tmp/python.sha256 \
    && mkdir -p /opt/python \
    && tar -xzf /tmp/python.tar.gz -C /opt/python --strip-components=1 \
    && rm /tmp/python.tar.gz /tmp/python.sha256 /tmp/python.sumline /tmp/SHA256SUMS \
    && /opt/python/bin/python3 --version
# Exactly the pinned commit: fetched by its SHA and checked after checkout.
RUN printf '%s' "$PQB_COMMIT" | grep -Eqx '[0-9a-f]{40}' \
    || { echo "PQB_COMMIT must be a 40-hex commit of fireblocks-labs/pqb" >&2; exit 1; }
RUN git init -q /src/pqb && cd /src/pqb \
    && git remote add origin https://github.com/fireblocks-labs/pqb \
    && git fetch -q --depth 1 origin "$PQB_COMMIT" \
    && git checkout -q --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$PQB_COMMIT" \
    && test -z "$(git status --porcelain)"
COPY requirements.txt /build/requirements.txt
# Every package is a wheel with a hash from requirements.txt. pqbitcoin is built from the checkout
# with the hashed build backend already installed, and adds no dependency of its own.
RUN /opt/python/bin/python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --require-hashes --only-binary :all: -r /build/requirements.txt \
    && /opt/venv/bin/pip install --no-deps --no-build-isolation --no-index /src/pqb/pqb \
    && /opt/venv/bin/pip check
COPY shipped_grinder.py /build/shipped_grinder.py
RUN /opt/venv/bin/python /build/shipped_grinder.py /src/pqb "$RUNTIME_IMAGE" /opt/qsb
# Upstream's licence and notices, from the same pinned checkout, travel with its binary and package.
RUN mkdir -p /opt/qsb/licenses/pqb \
    && cp /src/pqb/LICENSE /src/pqb/THIRD_PARTY_NOTICES.md /opt/qsb/licenses/pqb/

FROM ${RUNTIME_BASE}
ARG PQB_COMMIT
ARG BUILD_BASE
ARG RUNTIME_BASE
LABEL io.starknet-innovation.qsb.pqb-commit="${PQB_COMMIT}" \
      io.starknet-innovation.qsb.build-base="${BUILD_BASE}" \
      org.opencontainers.image.base.name="${RUNTIME_BASE}"
ENV DEBIAN_FRONTEND=noninteractive
# CPython's _crypt module links libcrypt.so.1.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcrypt1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --uid 10001 grinder
COPY --from=build /opt/python /opt/python
COPY --from=build /opt/venv /opt/venv
# Root-owned and read-only: the grinder user can run the binary but not change it.
COPY --from=build --chmod=0555 /opt/qsb /opt/qsb
COPY handler.py /opt/qsb/handler.py
# The start-up self-test builds upstream's known-answer problems in Python before any GPU work, and
# that needs every hash pqb uses (RIPEMD-160 among them) from this interpreter's OpenSSL. Building
# them here, on the CPU, fails the image instead of every worker.
RUN /opt/venv/bin/python -c 'from pqb import fleet; fleet.kat_files(fleet.grinder_kat())'
ENV QSB_PQB_COMMIT=${PQB_COMMIT} \
    QSB_GRINDER_BIN=/opt/qsb/grind \
    QSB_GRINDER_SHA256_FILE=/opt/qsb/grind.sha256 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
USER grinder
WORKDIR /home/grinder
CMD ["/opt/venv/bin/python", "/opt/qsb/handler.py"]
