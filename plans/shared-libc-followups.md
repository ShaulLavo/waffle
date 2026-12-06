# Shared libc follow-ups

Status: Idea. Follows the shared libc gaining file modes, umask, identity and
`mkstemp` (`packages/waffle/patches/wasi-libc/posix-modes.patch`).

## Name the shared startup object for what it does

`waffle-command-cwd.o` now defines the hooks of Waffle's libc profile (creation modes, the
process umask and the extended filestat) as well as the cwd. Rename it (with
`__waffle_command_cwd_default.c`, the `commandCwd` build options and the startup inventory) in one
change across every consumer.
