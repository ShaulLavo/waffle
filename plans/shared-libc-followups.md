# Shared libc follow-ups

Status: Idea. Follows the shared libc gaining file modes, umask, identity and
`mkstemp` (`packages/waffle/patches/wasi-libc/posix-modes.patch`).

## Remove tar's private mode shim

Tar carries its own copy of what the shared libc now provides:

- `packages/tar/wasi/waffle_wasi_shim.{c,h}` wraps `chmod`, `fchmod` and `fchmodat` over the
  `runtime_fs` mode imports and patches `st_mode` after `stat` with `waffle_augment_stat_mode`.
- `packages/tar/scripts/build-tar.ts` links with `-Wl,--wrap=chmod,--wrap=fchmod,--wrap=fchmodat`.
- `packages/tar/patches/wasi.patch` calls `waffle_augment_stat_mode` from libarchive's tree walk
  and `bsdtar`, and always defers `chmod` after `mkdir` because Preview 1 ignored the mode.

On the next tar rebuild, delete the shim, the `--wrap` flags and those hunks, keep the upstream
`umask`, `geteuid` and `mkdir` mode calls, and update `packages/tar/tests/source.test.ts` and the
tar rows in `docs/bun-patches.md`. Extraction must still restore modes in the tar browser tests.

## Name the shared startup object for what it does

`waffle-command-cwd.o` now installs the initial umask and the file-creation hooks as well as the
cwd. Rename it (with `__waffle_command_cwd_default.c`, the `commandCwd` build options and the
startup inventory) in one change across every consumer.
