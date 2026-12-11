# FIFO and socket file types in uutils programs

Status: **Approved** (2026-12-10, revised 2026-12-11).

## Problem

Waffle creates FIFOs and binds Unix sockets, and C programs see both. `stat` reports `S_IFIFO` from
the extended filestat's `FILESTAT_EXT_FIFO` flag (wasi-libc `waffle-v0.4.9`) and `S_IFSOCK` from the
`SOCKET_STREAM` filetype. The uutils programs built here do not:

- `ls` (`packages/coreutils`, `uu_ls` at `07763857f6b9a547742a994b58aef0ccd036198b`): `ls -l` prints
  `-` for a FIFO and a socket, because `uucore::fs::display_permissions` takes its non-unix branch,
  which knows only directories and links. `ls -F` adds no `|` or `=`, because `classify_file` checks
  FIFOs and sockets only under `cfg(unix)`.
- `find` (`packages/findutils`, vendored `uutils-find`, `src/find/matchers/entry.rs`): `find -type p`
  and `-type s` match nothing, because `FileType::from` checks those types only under `cfg(unix)`.

Both programs link Waffle's libc and the shared `waffle-command-cwd.o` startup object, so the
`st_mode` libc returns already carries `S_IFIFO` and `S_IFSOCK`. Only the programs' file-type
checks fail.

## Why not Rust std

The first version of this plan added `FileTypeExt::is_fifo` to `std::os::wasi::fs`. That cannot
work on stable Rust:

- All of `std::os::wasi::fs` is unstable (`#![unstable(feature = "wasi_ext")]`, issue 71213),
  `is_socket` included. A stable program cannot call any of it, so a new `is_fifo` there would not
  reach `ls` or `find` either.
- `wasm32-wasip1` is not `cfg(unix)`, so `std::os::unix::fs::FileTypeExt::is_fifo` is not available.
- Preview 1 has no FIFO filetype. Std's `FileType` holds the libc mode, so a FIFO is not a file,
  directory or symlink, but the only stable questions std answers are those three.

Building our own std to carry the method would mean nightly or `-Zbuild-std` in every program build,
for one method. That is not worth it.

## Fix

The uutils programs stat through `rustix`, which they already depend on. On
`target_os = "wasi"`, `rustix::fs::lstat` (or `stat` when following links) returns libc's
`st_mode`. rustix 1.1 has no `FileType::Fifo` or `FileType::Socket` on WASI (its libc backend
leaves them out, with a TODO to use WASI's `S_IFIFO`), so the programs classify `st_mode & S_IFMT`
with the `libc` crate's `S_IFIFO`, `S_IFSOCK`, `S_IFCHR` and `S_IFBLK`, which match wasi-libc's.
uucore already uses `rustix::fs::Stat` for `FileInformation` on wasi.

Programs stat again only when std's `FileType` is not a file, directory or symlink, so ordinary
listings cost no extra call.

1. **uucore** (`src/uucore/src/lib/features/fs.rs`): a wasi branch beside `cfg(unix)` that names the
   special type of a path, and a wasi `display_permissions` that builds the mode string from that
   `st_mode` through `display_permissions_unix`, so `ls -l` prints `p`, `s`, `c` and `b` and the real
   permission bits.
2. **uu_ls** (`src/uu/ls/src/display.rs`, `colors.rs`): `classify_file` and the color indicators ask
   uucore's wasi branch for FIFOs and sockets, so `ls -F` adds `|` and `=`.
3. **uutils-find** (`src/find/matchers/entry.rs`, `type_matcher.rs`, `printf.rs`): on wasi, one
   `FileType::of` conversion stats an entry whose type std reports as unknown, and the walk,
   `-xtype` and `-printf %Y` all use it, so `-type`, `-xtype` and `%y`/`%Y` name `p`, `s`, `c` and
   `b`. Done in the find patch.

Each patch is written against the pinned revision, so it can go upstream unchanged.

Until upstream takes them, our program builds carry the patches the way they carry other uutils
adaptations, each with a row and section in `docs/bun-patches.md`:

- `find`: the vendored `packages/findutils/vendor/uutils-find` carries the `entry.rs`,
  `printf.rs` and `type_matcher.rs` changes and a wasi-only `libc` dependency, in its existing `wasi.patch` and
  patch row. Done.
- `ls`: `uu_ls` is an unchanged git dependency today. It moves to a vendored copy with a `wasi.patch`,
  as `uutils-env` is, or to an owned dependency patch, as the checksum entries are. `uucore`'s change
  goes the same way. The row records the upstream revision and the change.

When upstream merges them, the uutils pins move and the local copies go.

## Dependency: readdir types

`find` and `ls` take an entry's type from `readdir` before they stat. Preview 1's `SOCKET_STREAM`
filetype has `DT_FIFO`'s value, so `readdir` reported a socket as a FIFO, and a FIFO's entry carried
the socket filetype. The fix is in wasi-libc and the host, with its own tests:
`readdir` reports both socket filetypes as `DT_SOCK` and stats an entry of unknown type, and the
host lists a FIFO as `UNKNOWN`, as its filestat already says. The socket checks below need that pin.

## Test

- The coreutils program tests check that `ls -l` on a FIFO starts with `p` and `ls -F` ends it with
  `|`, and that on a socket `ls -l` starts with `s` and `ls -F` ends it with `=`, never `p` or `|`.
- The findutils program tests check that `find . -type p` lists exactly the FIFO and
  `find . -type s` exactly the socket.
- Each check fails with the patch reverted.
