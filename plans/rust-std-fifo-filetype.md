# FIFO file type in Rust std programs

Status: **Approved**.

## Problem

Waffle creates FIFOs, and C programs see them: `stat` reports `S_IFIFO` from the extended filestat's
`FILESTAT_EXT_FIFO` flag (wasi-libc `waffle-v0.4.9`). Rust std programs on `wasm32-wasip1` do not.

- Rust std 1.98.1 on `wasm32-wasip1` calls libc `stat`, `lstat` and `fstat`, and Rust programs here
  link Waffle's libc (`-Clink-self-contained=no`, `tools/program-build-tools.ts`). So the mode Rust std
  holds already carries `S_IFIFO`.
- But `std::os::wasi::fs::FileTypeExt` has `is_block_device`, `is_char_device` and `is_socket`, and no
  `is_fifo`. `wasm32-wasip1` is not `cfg(unix)`, so `std::os::unix::fs::FileTypeExt::is_fifo` is not
  available either.
- uutils checks FIFOs only under `cfg(unix)`. On `wasip1` a FIFO is an unknown type.

Programs built here that show it:

- `ls` (`packages/coreutils`, `uu_ls`): `ls -l` prints `-` instead of `p` (`uucore::fs::display_permissions`
  takes its non-unix branch), and `ls -F` adds no `|` (`classify_file` checks FIFOs only under `cfg(unix)`).
- `find` (`packages/findutils`, vendored `uutils-find`, `src/find/matchers/entry.rs`): `find -type p`
  matches nothing.
- `cp -r` and `mv` (`packages/coreutils`) cannot tell a FIFO from other unknown types.

## Fix

The type belongs to Rust std, not to each program.

1. Rust std: add `FileTypeExt::is_fifo` to `std::os::wasi::fs`, as `self.as_inner().is(libc::S_IFIFO)`,
   beside `is_socket`. Send it upstream; until a stable Rust carries it, Waffle's Rust program builds use
   a std built from that source through the program build tools, at one pinned revision.
2. uutils: the FIFO checks in `uucore`/`uu_ls` and `uutils-find` accept `target_os = "wasi"` beside
   `unix` and call the std method. Send this upstream as well; pick it up by moving the uutils pins, with
   no local per-program patch.

## Test

- A Rust fixture built by `packages/waffle/scripts/build-rust-sysroot-fixtures.ts` creates a FIFO with
  `mkfifo` and binds a Unix socket in the same directory. For each it prints `is_fifo()` and
  `is_socket()` from `symlink_metadata(path).file_type()` and from its `read_dir` entry. It runs on Bun
  and in Chromium, Firefox and WebKit Workers. The FIFO prints `true` and `false` both ways, and the
  socket prints `false` and `true` both ways: a socket never reads as a FIFO.
- The coreutils program tests check that `ls -l` on a FIFO starts with `p` and `ls -F` ends it with `|`,
  and that on a socket `ls -l` starts with `s` and `ls -F` ends it with `=`, never `p` or `|`.
- The findutils program tests check that `find . -type p` lists exactly the FIFO and `find . -type s`
  exactly the socket.

The socket half needs readdir to tell the two apart first. Preview 1's `SOCKET_STREAM` filetype is 6,
the same value as wasi-libc's `DT_FIFO`, so `readdir` reports a socket as a FIFO today. That must be fixed
in wasi-libc and the host, with its own tests, before this plan's socket checks can pass.
