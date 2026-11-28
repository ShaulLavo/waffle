# seq

Print a sequence of numbers. The `coreutils` `ProgramPackage` exports this separate lazy guest at `/usr/bin/seq` with a `/bin/seq` alias.

## Supported behavior

- Unmodified upstream `uu_seq 0.13.0` from `uutils/coreutils` (`07763857f6b9a547742a994b58aef0ccd036198b`, MIT).
- Supports integers, negative numbers, decimal floats, arbitrary-precision integers, `-w`/`--equal-width`, `-s`/`--separator`, `-t`/`--terminator`, `-f`/`--format`, `--help`, and `--version`.
- Invalid arguments and zero increments exit with status 1.
- Writing nonempty output to a closed stdout fails with status 1; empty ranges such as `seq 2 1` exit with status 0. Nonempty writes to a broken stdout pipe (`EPIPE`) exit silently with status `141`.

## Source and verification

Built from [crates/utilities](../crates/utilities) via `bun run --cwd packages/coreutils build:utilities` and qualified with `bun run --cwd packages/coreutils test:utilities:wasi`.
