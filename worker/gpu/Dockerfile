# The qsb-app GPU worker: upstream's pqb grinder behind a Runpod serverless handler.
# Build context: this directory. worker/gpu/build-image.sh passes PQB_COMMIT, from
# src/pqb-core/provenance.json, and BUILD_BASE and RUNTIME_BASE: the two images below resolved to
# their digests at build time, which the image records in its labels.
# The image upstream runs its grinder in (pqb.grinderbin.DEFAULT_IMAGE; shipped_grinder.py checks it).
ARG RUNTIME_IMAGE=nvidia/cuda:12.6.3-base-ubuntu22.04
# Same Ubuntu release as the runtime image, so the virtual environment built here runs there.
ARG BUILD_IMAGE=ubuntu:22.04
ARG BUILD_BASE=${BUILD_IMAGE}
ARG RUNTIME_BASE=${RUNTIME_IMAGE}

FROM ${BUILD_BASE} AS build
ARG PQB_COMMIT
ARG RUNTIME_IMAGE
ENV DEBIAN_FRONTEND=noninteractive PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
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
RUN python3 -m venv /opt/venv \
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
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --uid 10001 grinder
COPY --from=build /opt/venv /opt/venv
# Root-owned and read-only: the grinder user can run the binary but not change it.
COPY --from=build --chmod=0555 /opt/qsb /opt/qsb
COPY handler.py /opt/qsb/handler.py
ENV QSB_PQB_COMMIT=${PQB_COMMIT} \
    QSB_GRINDER_BIN=/opt/qsb/grind \
    QSB_GRINDER_SHA256_FILE=/opt/qsb/grind.sha256 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
USER grinder
WORKDIR /home/grinder
CMD ["/opt/venv/bin/python", "/opt/qsb/handler.py"]
