# tail

Print final lines or bytes. The `coreutils` `ProgramPackage` exports this separate lazy guest at `/usr/bin/tail` with a `/bin/tail` alias.

## Supported behavior

- Upstream `uu_tail 0.13.0` from `uutils/coreutils` (`07763857f6b9a547742a994b58aef0ccd036198b`, MIT).
- Supports `-n`, `-c`, `+N` offsets, obsolete `-N`/`+N`, multiple files, `-q`/`--quiet`, `-v`/`--verbose`, `-z`/`--zero-terminated`, `--`, `--help`, `--version`, seekable `bounded_tail` on large files, `/dev/null`, `/dev/stdin`, and `/dev/fd/N` (including readable pipes lacking `FD_FILESTAT_GET` rights).
- Live pipes exit immediately with status 0 on `-n 0` / `-c 0`, stream to EOF for positive and negative counts, and stop cleanly on `SIGINT` (status 130).
- Closed stdin fails when stdin is read (except `-n 0`, which exits 0 without reading); closed stdout fails when nonempty output is written. Nonempty writes to a broken stdout pipe (`EPIPE`) exit silently with status `141`.

## Platform limits

- File follow modes (`-f`, `-F`, `--pid`) are not supported on WASI and exit with status 1 (`follow mode is not supported on this platform` or `cannot follow '-' by name`).

## Source and verification

Built from [crates/utilities](../crates/utilities) via `bun run --cwd packages/coreutils build:utilities` and qualified with `bun run --cwd packages/coreutils test:utilities:wasi`.

[The original transfer guide](../provenance/history/docs/tail.md) is frozen historical evidence from the earlier bespoke port.
