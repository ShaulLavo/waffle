# Tar compatibility

This package compiles upstream `libarchive` 3.8.11 (`bsdtar`) linked statically with `zlib` 1.4. It does not invoke a shell, external compression helper, native executable, or second runtime.

## Supported scope

- Create (`-c`), list (`-t`), and extract (`-x`) POSIX ustar, PAX (`paxr` default), and GNU tar archives.
- Built-in gzip compression and decompression (`-z` or magic-byte auto-detection) via static `zlib` 1.4. Upstream `libarchive` 3.8.11 validates deflate stream integrity and truncation on read, and does not verify the 8-byte gzip CRC32 trailer.
- File archives (`-f <path>`) and stdin/stdout pipelines (`-f -`).
- Multiple `-C <dir>` operands, `--strip-components`, member selection, `--exclude`, `-O`, `-k`, `-m`, `-p`, `-o`, `--no-same-owner`, and old `tf` keystrings.
- Regular files (`0777`), directories (`01777`, with deferred directory chmod so read-only directories like `0555` populate children first), relative and dangling symlinks, hard links (`ino` and `nlink`), and modification times (`utimensat`/`futimens`).

## Capability and metadata limits

Waffle runs every guest under one virtual filesystem principal. The WASI build enforces those bounds directly rather than fabricating success:

- Default extraction (`-x`) strips SUID, SGID, and sticky bits and applies the umask tar inherits from the process that started it, without attempting UID or GID restoration. `-o` and `--no-same-owner` are accepted as the default.
- `--same-owner`, `--acls`, `--xattrs`, `--fflags`, `--mac-metadata`, `--hfsCompression`, and `--chroot` exit nonzero before opening an archive or changing the filesystem.
- Preserving permissions (`-p`) restores `0777` on regular files and `01777` on directories through the shared libc's `fchmod` and `fchmodat`. Unsupported SUID (`04000`), SGID (`02000`), and regular-file sticky (`01000`) bits return `ENOTSUP`, print a diagnostic, and exit nonzero.
- Extracting FIFOs, character devices, block devices, or sockets fails with `ENOTSUP` without creating placeholder files.
- Unsupported compression options (`-j`, `-J`, `-y`, `-Z`, `--zstd`, `--lzma`, `--lzip`, `--lz4`, `--lzop`, `--lrzip`, `--grzip`, `--use-compress-program`) fail in `-c`, `-t`, and `-x`. Auto-detected streams requiring an external decompressor (such as `.tar.xz` or `.tar.zst`) fail with a diagnostic naming the unavailable filter.

## Shared runtime dependencies

- Guest `cwd` comes from Waffle's shared patched `wasi-libc` CRT (`waffle-command-cwd.o`, K2), verified via `tools/wasi-command-startup-inventory.ts` (`tar-libarchive-c`). This package adds no per-program `cwd` startup shim.
- File modes, ownership and the umask come from the same shared libc (`stat`, `chmod`, `umask`, `geteuid`); tar adds no mode adapter of its own.
- Non-UTF-8 raw byte filenames preserve exact bytes in `libarchive`, and require Waffle's byte-aware WASI and `runtime_fs` pathname codec (K10) for end-to-end guest round trips.
