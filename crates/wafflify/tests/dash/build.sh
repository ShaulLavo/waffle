#!/usr/bin/env bash
# Build the two dash 0.5.12 fixtures in an empty directory, outside the checkout.
# Usage from the repository root: bash crates/wafflify/tests/dash/build.sh "$DASH_FIXTURES"
set -euo pipefail
: "${WASI_SDK_PATH:?set WASI_SDK_PATH to wasi-sdk 34}"
out=$(realpath "${1:?pass an empty fixture directory}")
work=$(mktemp -d "$out/build.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

bash packages/waffle/scripts/build-wasi-libc.sh "$work/sysroot"
cd "$work"
curl -fsSL https://deb.debian.org/debian/pool/main/d/dash/dash_0.5.12.orig.tar.gz -o dash.tar.gz
echo '6a474ac46e8b0b32916c4c60df694c82058d3297d8b385b74508030ca4a8f28a  dash.tar.gz' | sha256sum -c -
mkdir native wasm
tar -xzf dash.tar.gz --strip-components=1 -C native
tar -xzf dash.tar.gz --strip-components=1 -C wasm
(cd native && ./configure && make -j4)
cp native/src/dash "$out/dash"

lib="$work/sysroot/lib/wasm32-wasip1"
objects="$lib/waffle-command-cwd.o $lib/waffle-process.o $lib/waffle-continuation-fork.o"
emulated="-D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID -D_WASI_EMULATED_MMAN"
flags="-Oz -flto $emulated -D_WAFFLE_CONTINUATION_FORK -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false"
link="-Oz -flto $objects -Wl,--export=__waffle_fork_arena -Wl,--max-memory=268435456 -Wl,-z,stack-size=8388608"
link+=" -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-getpid -lwasi-emulated-mman"
link+=" -Wl,-mllvm,-wasm-enable-sjlj -Wl,-mllvm,-wasm-use-legacy-eh=false -lsetjmp"
cd wasm
CC="$WASI_SDK_PATH/bin/clang --target=wasm32-wasip1 --sysroot=$work/sysroot" \
  CFLAGS="$flags" LDFLAGS="$link" ./configure --host=wasm32-wasip1
# Keep the fixture's wait3(status, flags, NULL) on libc's waitpid path. No row execs.
make -C src builtins.def CFLAGS=-O2
make -C src builtins.h
make -j4 CFLAGS="$flags -Dvfork=fork '-Dwait3(s,f,r)=waitpid(-1,s,f)'"
cp src/dash "$out/dash.wasm"
