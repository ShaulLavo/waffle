# Waffle coreutils

WASI core utilities for Waffle. Import `coreutils` and pass it to Waffle's generic program installer.

- Plain WASI guests: `cp`, `env`, `ls`, `mv`, `nl`, `rm`, `sort`, `touch`, `uniq`, isolated crates for `cat`, `mkdir`, `seq`, `tail`, `head`, `cut`, `tr`, `wc`, `echo`, `date`, the nine checksum utilities, plus upstream `ncurses 6.6` `clear`.
- Threaded WASI guest: upstream `dd`, which reports progress from a worker thread ([docs/dd.md](docs/dd.md)).
- `which` uses Waffle's lookup-only `runtime_proc.access_*` query without loading candidates.
- `env` and `waffle-process-consumer` are relocated from qualified Bash `95827ca4ef80e367bf0eef7b548b6a58683c8719`.

`programs.provisional.json` preserves the source transfer record. The runtime package owns installation, process admission and cleanup.

## Checks

```sh
bun run --cwd packages/coreutils test:native
bun run --cwd packages/coreutils prepare:package
```

Shipping artifacts require Waffle's patched wasi-libc sysroot and guest verifier.
