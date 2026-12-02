#!/usr/bin/env bash
# Builds the GPU worker image for linux/amd64, from the repository root:
#   worker/gpu/build-image.sh OUTPUT METADATA_FILE
# OUTPUT is buildx's --output (pushing or not); METADATA_FILE receives buildx's metadata.
# The pqb commit comes from src/pqb-core/provenance.json. Both base images are resolved to their
# digests now, built from by digest and recorded in the image's labels; no digest is kept in the
# repository. Under GitHub Actions the resolved values are also written to $GITHUB_OUTPUT.
set -euo pipefail
output="$1" metadata="$2"
commit="$(jq -er '.commit' src/pqb-core/provenance.json)"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "provenance.json commit is not a 40-hex commit" >&2; exit 1; }
default() { sed -n "s/^ARG $1=//p" worker/gpu/Dockerfile; }
resolve() {
  local digest
  digest="$(docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' | jq -er '.digest')"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "cannot resolve $1 to a digest" >&2; exit 1; }
  printf '%s@%s' "$1" "$digest"
}
build_image="$(default BUILD_IMAGE)" runtime_image="$(default RUNTIME_IMAGE)"
[[ -n "$build_image" && -n "$runtime_image" ]] || { echo "Dockerfile lacks BUILD_IMAGE or RUNTIME_IMAGE" >&2; exit 1; }
build_base="$(resolve "$build_image")"
runtime_base="$(resolve "$runtime_image")"
labels=()
if [[ -n "${GITHUB_SHA:-}" ]]; then
  labels+=(--label "org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"
           --label "org.opencontainers.image.revision=$GITHUB_SHA")
fi
docker buildx build worker/gpu \
  --platform linux/amd64 \
  --build-arg "PQB_COMMIT=$commit" \
  --build-arg "BUILD_BASE=$build_base" \
  --build-arg "RUNTIME_BASE=$runtime_base" \
  ${labels[@]+"${labels[@]}"} \
  --provenance=false \
  --output "$output" \
  --metadata-file "$metadata"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "commit=$commit"
    echo "build-base=$build_base"
    echo "runtime-base=$runtime_base"
  } >> "$GITHUB_OUTPUT"
fi
