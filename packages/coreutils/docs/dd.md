# dd

Copy and convert data between files, pipes and standard streams. The `coreutils` `ProgramPackage` exports this separate lazy guest at `/usr/bin/dd` with a `/bin/dd` alias.

## Supported behavior

- Upstream `uu_dd 0.13.0` from `uutils/coreutils` (`07763857f6b9a547742a994b58aef0ccd036198b`, MIT).
- `if=`, `of=`, `bs=`, `ibs=`, `obs=`, `cbs=`, `skip=`, `seek=`, `count=`, `status=`, and the `conv=` conversions (`ascii`, `ebcdic`, `ibm`, `block`, `unblock`, `lcase`, `ucase`, `swab`, `sync`, `sparse`, `excl`, `nocreat`, `notrunc`, `noerror`, `fdatasync`, `fsync`).
- `iflag=fullblock`, `count_bytes`, `skip_bytes`, and `oflag=append` and `seek_bytes`. Flags that need Linux open flags, such as `direct`, `sync` and `nofollow`, exit with status 1 and `feature not implemented on this system`.
- Standard input and standard output, including `dd` without `if=` or `of=`.
- `status=progress` prints progress at most once a second, from the progress thread.
- `SIGUSR1` does not request a progress report; upstream installs that handler only on Linux.

## Threads

The guest builds for `wasm32-wasip1-threads`. Each run starts a progress thread, which prints progress and the final record counts, and dd joins it before exiting. A run that copies anything also starts an alarm thread that sleeps in one-second steps and is still sleeping when dd exits; the runtime ends it with the process.

The guest's memory is shared and capped at 256 MiB. A 100 MiB copy peaks at 98 pages (about 6 MiB) with the default block size and at 162 pages (about 10 MiB) with `bs=4M`; the block buffer grows with `bs`.

## Source and verification

Built from [crates/utilities](../crates/utilities) via `bun run --cwd packages/coreutils build:utilities`. `crates/utilities/patches/wasi-utilities.patch` gives dd descriptor 1 directly for standard output, because Rust's standard library cannot duplicate a descriptor on WASI.

`bun run --cwd packages/coreutils test:dd:wasi` runs dd on the default launcher. It compares the output bytes, exit status and final record counts with `fixtures/dd.json`, a recording of native dd built from the same patched source, and checks each thread's start and exit in the runtime's operation diagnostics. Progress text depends on timers and is not compared. After changing the patch, `Cargo.lock`, the toolchain or `tests/helpers/dd-cases.ts`, re-record with `bun run --cwd packages/coreutils record:dd`.
