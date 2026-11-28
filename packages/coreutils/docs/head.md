# head

Print initial lines or bytes. The `coreutils` `ProgramPackage` exports this separate lazy guest at `/usr/bin/head` with a `/bin/head` alias.

## Supported behavior

- Upstream `uu_head 0.13.0` from `uutils/coreutils` (`07763857f6b9a547742a994b58aef0ccd036198b`, MIT).
- `-n COUNT`, `--lines`, `-c COUNT`, `--bytes`, negative counts, size suffixes (`b`, `K`, `KB`, `KiB`), obsolete `-NUM`, `-q`/`--quiet`/`--silent`, `-v`/`--verbose`, `-z`/`--zero-terminated`, `--`, `--help`, and `--version`.
- Seekable standard input rewinds past any read-ahead buffer so consecutive `head` invocations, repeated `-` operands, and trailing consumers continue at the exact next byte. Backward negative counts (`-n -N`, `-c -N`) on large seekable inputs respect nonzero starting offsets. Descriptors with `FD_READ` and `FD_TELL` but without `FD_SEEK` stay readable without attempting offset restoration.
- Non-seekable pipes return immediately after the requested prefix and support `head -n0` without consuming buffered bytes.
- Closed stdin fails when stdin is read; closed stdout fails when nonempty output is written and succeeds for zero-output calls (`-n0`, `-c0`). Nonempty writes to a broken stdout pipe (`EPIPE`) exit silently with status `141`.
- Standard-input headers print `==> 'standard input' <==`, matching GNU `head`.

## Source and verification

Built from [crates/utilities](../crates/utilities) via `bun run --cwd packages/coreutils build:utilities` and qualified with `bun run --cwd packages/coreutils test:utilities:wasi`.

[The original transfer guide](../provenance/history/docs/head.md) is frozen historical evidence from the earlier 0.12.0 port.
