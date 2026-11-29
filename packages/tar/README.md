# Waffle tar

Optional upstream `libarchive` 3.8.11 (`bsdtar`) and `zlib` 1.4 for Waffle, built as a WASI guest.

```ts
import { tar } from "@waffle-os/tar";
await runtime.programs.onDemand(tar.pick("tar"));
```

`/usr/bin/tar` and `/bin/tar` share one lazy program. It creates, lists, and extracts plain and gzip tar archives, preserving POSIX modes, timestamps, symlinks, and hard links through Waffle's capability ABI. Unsupported ownership, ACL, xattr, file-flag, special-node, and external-filter operations fail explicitly.

See [compatibility](docs/compatibility.md), [build and verification](docs/build.md), [build recipe](build-recipe.json), and [pinned provenance](sources.lock.json).
