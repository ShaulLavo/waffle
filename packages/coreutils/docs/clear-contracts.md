# Clear contract checks

`clear` is built from pinned upstream `ncurses 6.6` (`ncurses-6.6.tar.gz`) and qualified against an unmodified native `ncurses 6.6` oracle built from the same archive.

## Upstream source and local adaptations

Provenance, archive SHA-256, `COPYING` (`MIT-open-group`) digest, and local file hashes live in [clear.source.json](../provenance/clear.source.json).

Local WASI adaptations are bounded to two files:

- [clear/compat/termios.h](../clear/compat/termios.h) supplies non-tty POSIX `<termios.h>` stubs (`ENOTTY`, `B0`) so `libtinfo` and `progs/tty_settings.c` compile unchanged on `wasm32-wasip1`.
- [clear/patches/clear-wasi.patch](../clear/patches/clear-wasi.patch) adds the `xterm-ghostty` alias to the `ghostty` entry in `misc/terminfo.src` before `MKfallback.sh` generates `fallback.c`, and adds `check_stdout()` in `progs/clear.c` so `fflush(stdout)` and `ferror(stdout)` failures exit 1 with a stderr diagnostic.

## Qualification matrix

[tests/clear-wasi.test.ts](../tests/clear-wasi.test.ts) packs `@waffle-os/coreutils` and `@waffle-os/runtime`, installs the packed package into a fresh scratch consumer, and runs the packed `clear.wasm` through Waffle's real `preview1-worker` and `fs-worker` against the unmodified native `ncurses 6.6` oracle:

- **Terminfo.** Compiled-in fallbacks (`xterm`, `xterm-256color`, `ghostty`, `xterm-ghostty`, `vt100`, `ansi`, `screen`, `tmux-256color`, `dumb`), VFS `$TERMINFO` custom entries and overrides, and default `/usr/share/terminfo` lookup without `$TERMINFO`.
- **Explicit flags.** Default output, `-x`, `-xx`, `-T TERM`, attached `-TTERM`, combined `-xT TERM`, last `-T` precedence, `--`, and `-V`.
- **Closed stdout.** Omitted fd 1 on default `clear`, `-x`, `-V`, and invalid inputs exits 1 with empty stdout and a write-failure or error diagnostic on stderr.
- **Invalid terminals and arguments.** Missing `$TERM`, empty `$TERM`, unknown terminal names, `dumb`, missing `-T` argument, unknown flags, and unexpected operands match upstream exit status and empty stdout.

Host oracle comparisons run with non-tty stdin (`DEVNULL`) so `ncurses` uses `ospeed = B0` and emits no serial baud-rate NUL padding, matching WASI non-tty descriptors.
