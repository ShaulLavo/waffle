# cat

Concatenate files or standard input to standard output. The `coreutils` `ProgramPackage` exports this separate lazy guest at `/usr/bin/cat` with a `/bin/cat` alias.

## Supported behavior

- Upstream `uu_cat 0.13.0` from `uutils/coreutils` (`07763857f6b9a547742a994b58aef0ccd036198b`, MIT).
- Standard flags including `-n`, `-b`, `-E`, `-T`, `-s`, `-v`, `-A`, `-e`, `-t`, `-u`, `--help`, and `--version`.
- Preserves raw bytes including NUL and invalid UTF-8.
- Reads `/dev/null`, `/dev/stdin`, and `/dev/fd/N` streams alongside regular files and `-`.
- Reports closed stdin (when stdin is selected) and closed stdout (when nonempty output is written) with exit status 1. Named-file-only runs succeed when stdin is closed, empty output succeeds when stdout is closed, and nonempty writes to a broken stdout pipe (`EPIPE`) exit silently with status `141`.

## Source and verification

Built from [crates/utilities](../crates/utilities) via `bun run --cwd packages/coreutils build:utilities` and qualified with `bun run --cwd packages/coreutils test:utilities:wasi`.
