# clear

Clear the terminal screen using upstream `ncurses 6.6` `clear` and `libtinfo`. The `coreutils` `ProgramPackage` exports this lazy WASI guest at `/usr/bin/clear` with a `/bin/clear` alias.

```ts
import { coreutils } from "@waffle-os/coreutils";
import { installPrograms } from "@waffle-os/runtime/programs";

const installed = await installPrograms(runtime, [coreutils.pick("clear")], { launcher });
await installed.dispose();
```

Installing the family does not fetch or start `clear`. The runtime owns markers, conflicts, first-use admission, process lifetimes, and disposal. `@waffle-os/base` includes this family with the other everyday programs. See [installing program packages](../../../docs/guides/install-program-packages.md).

## Terminfo and flags

`clear [-T TERM] [-V] [-x]` comes from pinned upstream `ncurses 6.6` (`progs/clear.c`, `progs/clear_cmd.c`, `progs/tty_settings.c`, and `libtinfo.a`).

- **VFS terminfo lookup.** At runtime, `libtinfo` searches `$TERMINFO`, `$TERMINFO_DIRS`, and `/usr/share/terminfo` inside the Waffle filesystem first.
- **Compiled-in fallbacks.** When no matching VFS terminfo entry exists, `libtinfo` falls back to entries compiled from `ncurses 6.6`'s `misc/terminfo.src`: `xterm`, `xterm-256color`, `ghostty` (with the `xterm-ghostty` alias), `vt100`, `ansi`, `screen`, `tmux-256color`, and `dumb`.
- **Flags.** `-T TERM` (including attached `-TTERM` and combined short flags like `-xT TERM`) overrides `$TERM`; the last `-T` wins. `-x` omits the `E3` scrollback-erase sequence (`ESC [ 3 J`). `-V` prints `ncurses 6.6.20251230`. Unknown options and unexpected operands fail with status 1 and a usage message before emitting escape bytes.
- **Invalid terminals and `dumb`.** Missing `$TERM`, empty names, and unknown terminal names fail with status 1 and a diagnostic on stderr. `TERM=dumb` resolves to an entry without `clear_screen` and exits 1 with empty stdout and empty stderr, matching upstream `ncurses`.
- **Closed stdout and write errors.** `clear` checks `ferror(stdout)` and `fflush(stdout)` after `-V` and after `clear_cmd` (before evaluating an `ERR` return), so a closed stdout descriptor or write error exits 1 with a `clear: write failed:` diagnostic on stderr even when a terminal entry emits `E3` without a `clear` capability.

## Build and runtime notes

`clear` builds against Waffle's common patched `wasi-libc` profile (`tools/program-build-tools.ts`) with no private `cwd` or `PWD` hook. Relative `TERMINFO` paths therefore depend on canonical `wasi-libc` CRT `cwd` initialization; absolute `TERMINFO` paths and `/usr/share/terminfo` work from any working directory.

`test:clear:wasi` packs `@waffle-os/coreutils` and verifies `dist/THIRD_PARTY_NOTICES.txt`. Generating `notices` runs offline `cargo metadata` over both the workspace manifest and the isolated `crates/checksums` manifest, so prepare those locked Cargo inputs first in a fresh checkout:

```sh
cargo fetch --locked
node packages/coreutils/scripts/prepare-checksum-source.ts
cargo fetch --locked --manifest-path packages/coreutils/crates/checksums/Cargo.toml
bun run --cwd packages/coreutils build:clear
bun run --cwd packages/coreutils notices
bun run --cwd packages/coreutils test:clear:source
bun run --cwd packages/coreutils test:clear:wasi
```

[The original transfer guide](../provenance/history/docs/clear.md) is frozen historical evidence from the replaced fixed-profile Rust prototype.
