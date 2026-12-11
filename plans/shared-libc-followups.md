# Shared libc follow-ups

Follow-ups to the shared libc gaining file modes, umask, identity and `mkstemp` in
`waffle-computer/wasi-libc`.

## Name the shared startup object for what it does

Status: Idea.

`waffle-command-cwd.o` now defines the hooks of Waffle's libc profile (creation modes, the
process umask and the extended filestat) as well as the cwd. Rename it (with
`__waffle_command_cwd_default.c`, the `commandCwd` build options and the startup inventory) in one
change across every consumer.

## Link the process surface with the profile

Status: Approved (2026-12-11). Lands with the change that removes `runtime_proc.cwd` and
`waffle-command-cwd.o`, which already redefines the profile's link set and rebuilds every shipped
artifact, so the programs are rebuilt and verified once.

`wasiBuildConfiguration` links `waffle-process.o` only for the fork profile
(`tools/program-build-tools.ts`). Every other C program built with the shared configuration
resolves `pipe`, `pipe2`, `dup`, `dup2`, `dup3`, `wait`, `waitpid`, `kill`, `getpid` and close-on-exec
tracking to the weak defaults in `libc.a`. So an unmodified program that calls `pipe()` without
`fork()` gets `ENOTSUP`.

- **Link set.** The profile's link set includes `waffle-process.o` for every program. `wasm-ld`
  drops what a program does not call, so a program that uses none of these calls stays
  byte-identical.
- **Stock-WASI harness.** `tools/program-wasi-command.ts` gains stubs for the process surface that
  keep today's results on a stock host: `ENOTSUP` for `pipe2` and `fd_dup`, and a no-op for
  close-on-exec.
- **Verification.** `verifyWasiGuest`'s `runtimeProc` modes and the startup import inventory
  (`tools/wasi-command-startup-inventory.ts`) accept the process surface.
- **Tests.** A C program built with the default options gets a working `pipe()` and `dup2()` with
  no fork. `tooling/test-wasi-libc.ts` drops its hand-linking of the process object for
  `libc-pipe-fstat` and `libc-descriptor-io`.

Measured with the shared profile's compile and link flags (`-O2`, exnref setjmp,
`waffle-command-cwd.o`), with and without `waffle-process.o`:

| Program                             | Default  | With `waffle-process.o` | New `runtime_proc` imports      |
| ----------------------------------- | -------- | ----------------------- | ------------------------------- |
| `printf` only                       | 26,308 B | 26,308 B                | none                            |
| `fopen`, `open(O_CLOEXEC)`, `fcntl` | 36,874 B | 37,111 B (+237)         | `fd_dup`, `fd_cloexec`          |
| `pipe` and `dup2`                   | 41,213 B | 41,547 B (+334)         | `pipe2`, `fd_dup`, `fd_cloexec` |

The size cost is negligible. The change in behaviour is the point: any program that opens with
`O_CLOEXEC` or calls `fcntl` now tracks close-on-exec through `runtime_proc`, so the rebuild touches
most shipped C families.
