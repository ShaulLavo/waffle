# mkdir

Create directories. The `coreutils` `ProgramPackage` exports this separate lazy guest at `/usr/bin/mkdir` with a `/bin/mkdir` alias.

## Supported behavior

- Upstream `uu_mkdir 0.13.0` from `uutils/coreutils` (`07763857f6b9a547742a994b58aef0ccd036198b`, MIT).
- Standard flags including `-p`/`--parents`, `-m`/`--mode`, `-v`/`--verbose`, `--`, `--help`, and `--version`.
- Explicit `-m` octal and symbolic modes apply to newly created leaf directories through Waffle's capability-scoped `runtime_fs.path_filestat_set_mode` import. Parent directories created with `-p` and pre-existing directories keep their own modes. Mode bits outside Waffle's directory mask (`01777`) fail with `ENOTSUP` before any directory is created, and any runtime mode failure removes the newly created leaf so no partial `0700` directory remains.
- Working directory resolution comes from Waffle's shared `wasi-libc` command startup (`waffle-command-cwd.o`) rather than `PWD`.
- Closed stdout fails `-v` and `--help`/`--version` with exit status 1 while quiet `mkdir` succeeds.

## Source and verification

Built from [crates/utilities](../crates/utilities) via `bun run --cwd packages/coreutils build:utilities` and qualified with `bun run --cwd packages/coreutils test:utilities:wasi`.
