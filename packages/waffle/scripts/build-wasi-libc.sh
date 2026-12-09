#!/usr/bin/env bash
set -euo pipefail

# Installs one of Waffle's hash-pinned prebuilt sysroots (wasm32-wasip1 by default, or
# wasm32-wasip1-threads) from ShaulLavo/wasi-libc. Pin source of truth: scripts/wasi-libc.json.
readonly repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly sdk=${WASI_SDK_PATH:-/work/cache/wasi-sdk-34.0-x86_64-linux}

if [[ -n "${WASI_LIBC_SCRATCH_ROOT:-}" ]]; then
  readonly scratch=$WASI_LIBC_SCRATCH_ROOT
elif [[ -d /work/tmp && -w /work/tmp ]]; then
  readonly scratch=/work/tmp
else
  readonly scratch=${TMPDIR:-/tmp}
fi

target=wasm32-wasip1
if [[ $# == 3 && "$1" == --target ]]; then
  target=$2
  shift 2
fi
if [[ $# != 1 || -e "$1" || -L "$1" ]]; then
  echo 'Usage: build-wasi-libc.sh [--target TRIPLE] NEW_OUTPUT_DIRECTORY (must not exist)' >&2
  exit 1
fi
readonly target
if [[ ! -f "$repo/scripts/wasi-libc.json" ]]; then
  echo "Missing wasi-libc pin manifest: $repo/scripts/wasi-libc.json" >&2
  exit 1
fi
if [[ ! -x "$sdk/bin/clang" || ! -f "$sdk/VERSION" ]]; then
  echo 'WASI_SDK_PATH must name the pinned wasi-sdk directory (missing bin/clang or VERSION)' >&2
  exit 1
fi

missing=()
for tool in node python3 setsid timeout; do
  command -v "$tool" >/dev/null || missing+=("$tool")
done
if ((${#missing[@]})); then
  echo "build-wasi-libc.sh needs ${missing[*]} on PATH (Node.js, Python 3, GNU coreutils timeout, util-linux setsid)" >&2
  exit 1
fi

if [[ ! -d "$scratch" || ! -w "$scratch" ]]; then
  echo "Scratch root is not a writable directory: $scratch (set WASI_LIBC_SCRATCH_ROOT)" >&2
  exit 1
fi

if [[ -f "$repo/dist/tooling/program/wasi-libc-install.js" ]]; then
  readonly installer="$repo/dist/tooling/program/wasi-libc-install.js"
elif [[ -f "$repo/tooling/program/wasi-libc-install.ts" ]]; then
  readonly installer="$repo/tooling/program/wasi-libc-install.ts"
elif [[ -f "$repo/../../tools/wasi-libc-install.ts" ]]; then
  readonly installer="$repo/../../tools/wasi-libc-install.ts"
else
  echo "Missing packaged wasi-libc-install helper under $repo" >&2
  exit 1
fi

readonly output=$(realpath -m "$1")
readonly output_parent=$(dirname "$output")
readonly output_name=$(basename "$output")
mkdir -p -- "$output_parent"
readonly work=$(mktemp -d "$scratch/waffle-wasi-libc-XXXXXX")
readonly stage=$(mktemp -d "$output_parent/.${output_name}.install-stage.XXXXXX")
active=
stop_group() {
  [[ -n "$active" ]] || return 0
  kill -TERM -- "-$active" 2>/dev/null || true
  kill -KILL -- "-$active" 2>/dev/null || true
  wait "$active" 2>/dev/null || true
  for ((attempt=0; attempt<100; attempt++)); do
    if ! kill -0 -- "-$active" 2>/dev/null; then active=; return 0; fi
    sleep 0.01
  done
  echo "Process group $active did not disappear; retained scratch: $work $stage" >&2
  return 1
}
cleanup() {
  trap '' INT TERM
  if stop_group; then rm -rf -- "$work" "$stage"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "$work/tmp"
export TMPDIR="$work/tmp" TMP="$work/tmp" TEMP="$work/tmp"
export WASI_SDK_PATH="$sdk"
export WAFFLE_WASI_LIBC_STAGE_DIR="$stage"
# Background wait is interruptible in Bash; a foreground external command would
# defer the TERM trap until after child descendants finished.
set +m
run() {
  setsid timeout --kill-after=1s "${WASI_LIBC_COMMAND_TIMEOUT_SECONDS:-600}s" "$@" <&0 &
  active=$!
  local status=0
  wait "$active" || status=$?
  stop_group || return 1
  return "$status"
}

run node "$installer" --target "$target" "$repo" "$output"
