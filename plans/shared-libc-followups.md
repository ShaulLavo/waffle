# Shared libc follow-ups

Status: Idea. Follows the shared libc gaining file modes, umask, identity and
`mkstemp` in `ShaulLavo/wasi-libc`.

## Name the shared startup object for what it does

`waffle-command-cwd.o` now defines the hooks of Waffle's libc profile (creation modes, the
process umask and the extended filestat) as well as the cwd. Rename it (with
`__waffle_command_cwd_default.c`, the `commandCwd` build options and the startup inventory) in one
change across every consumer.

## Refuse `O_CREAT | O_DIRECTORY` as Linux does

An open with `O_CREAT | O_DIRECTORY` of an existing directory by name opens the directory in
Waffle. Linux 6.4 and later refuse the flag pair with `EINVAL` before the lookup, whatever the
name names (`build_open_flags` in `fs/open.c`), so the same open fails there, for a missing name
too. Refuse the pair once in the shared open path (`path_open_mode`, `path_open_cooperative` and
the `/dev/fd/N` reopen), keep the `EISDIR` answers for write intent and for `O_CREAT` without
`O_DIRECTORY`, and add a native-compared posix-modes line for an existing and a missing name.
