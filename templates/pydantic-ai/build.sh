#!/usr/bin/env bash
# Build from a fixed SDK tree. The DiOS checkout may have unrelated local changes.
set -euo pipefail
repo=$(cd "${1:?Pass the DiOS repository path}" && pwd)
cd "$(dirname "$0")"
revision=ec93881b8f556b5124d97acbcb02df5dac65380e
stage=$(mktemp -d "${TMPDIR:-/tmp}/dual.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
git -C "$repo" archive "$revision:sdk/python" | tar -xf - -C "$stage"
mkdir "$stage/wheels" "$stage/sdk-wheel"
if [[ -n "${WHEELHOUSE:-}" ]]; then
  for wheel in "$WHEELHOUSE"/*.whl; do
    case "${wheel##*/}" in
      [Dd][Ii][Oo][Ss]_[Ss][Dd][Kk]-*) echo "SDK wheel must come from the pinned DiOS source" >&2; exit 1 ;;
    esac
  done
fi
SOURCE_DATE_EPOCH=$(git -C "$repo" show -s --format=%ct "$revision")
export SOURCE_DATE_EPOCH
"${PYTHON:-python3}" -m pip wheel --no-deps --wheel-dir "$stage/sdk-wheel" "$stage"
offline=0
if [[ -n "${WHEELHOUSE:-}" ]]; then
  offline=1
  cp "$WHEELHOUSE"/*.whl "$stage/wheels/"
fi
mkdir "$stage/dual_agent"
cp dual_agent/*.py "$stage/dual_agent/"
cp Dockerfile requirements.txt "$stage/"
docker build --build-arg PIP_NO_INDEX="$offline" --progress=plain -t "${IMAGE:-diagent-pydantic:local}" "$stage"
