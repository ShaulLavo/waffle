# Python

`@waffle-os/python` prepares the official CPython 3.15.2 `wasm32-wasip1` interpreter for the Waffle runtime the page already owns. The public installer is `installPython`; it borrows the caller's runtime and generic launcher.

```ts
import { installPython } from "@waffle-os/python/install";
const python = await installPython(runtime, { launcher });
// Spawn /usr/bin/python or /usr/bin/python3 with the existing process controller.
await python.dispose();
```

`installPython` is the production composition with Waffle's generic installer. It uses
`createPythonPackage` with no per-program launcher override; the interpreter links
Waffle's shared Preview 1 command-cwd startup object (`waffle-command-cwd.o`) so the
kernel's requested cwd establishes libc cwd before `main` while ordinary `env.PWD`
passes through unchanged. Lower-level `createPythonProgram` remains the payload/source
implementation.

The canonical program path is `/usr/bin/python`. `/usr/bin/python3` and `/bin/python3` are aliases of that same program, so a shell can find `python3` through `/usr/bin` or `/bin` on PATH. Its fixed CPython argv0 is `/cross-build/wasm32-wasip1/python.wasm`. `createPythonProgram` is lazy: construction does not fetch the interpreter or payload. The first `source()` call loads the interpreter and prepares the payload, and concurrent calls share that work.

For collection loading, `createPythonPackage(runtime).pick("/usr/bin/python3")` selects the original Python entry and payload owner. Once that package is installed, `runtime.programs.get("/bin/python3")` returns the same handle as `runtime.programs.get("python")`. Alias selectors are absolute paths in Waffle's catalog contract; `python3` alone is a shell command name, not a catalog selector. Preloading or executing either alias shares the canonical program's cached source, payload preparation, compiled module, and disposal fences. Aliases do not add another interpreter asset or guest filesystem copy.

Serve `python.wasm`, `python-stdlib.json`, `python-files/**`, `python.NOTICES.txt`, and `wasi-libc.NOTICES.txt` from the qualified [Python build](python-build.md). The manifest's file URLs resolve relative to its URL. Defaults point to the package's `assets/` files. Keep the manifest and its full unpruned payload together; the interpreter is a separate asset, never a duplicate VFS file.

The Waffle package installer registers the executable and starts it through Waffle's generic process path. Every payload file's byte count and SHA-256 must match before any file is installed, and filesystem drain completes before the interpreter can launch. Successful later spawns reuse the cached program. A failed attempt rolls back unchanged files it created and lets a later spawn retry.

The supported slice is `--version`, `-c`, script files and arguments, standard-library imports including `json`, `os`, `sys`, and `sysconfig`, ordinary guest file I/O, stdin/stdout/stderr, exit status, and the caller's requested cwd for `os.getcwd()` and relative paths. The `socket` module works over Waffle's kernel sockets: TCP and UDP on the runtime's loopback, `getaddrinfo` through the kernel's `/etc/hosts` and its DNS forwarder, and `getservbyname` through `/etc/services`. Names, datagrams and connections outside the loopback leave only through the `resolve`, `datagram` and `connect` egress the page passes as `networkEgress` when it launches Python; without them, lookups fail with `EAI_AGAIN` and external sends with `ENETUNREACH`. Subprocesses, threads, TLS (`ssl`), pip, dynamic native extensions, and interactive REPL behavior are outside this slice. This is a WASI build, not a promise that every CPython module works in a browser.

## Options and payload ownership

`PythonOptions` accepts either raw-byte `source` or `wasmUrl`; there is no `workerUrl` option because worker selection belongs to Waffle's package installer. The packaged `assets/python.wasm` is prepared, so its receipt goes with it: when `source` or `wasmUrl` serves those bytes from elsewhere, also pass `prepared: PYTHON_PREPARED`. Without a receipt the runtime treats the bytes as unprepared and refuses them. Supply either `payloadUrl` or `payload`, where `payload` is a `PythonPayloadManifest` or a lazy function returning one. If omitted, the interpreter and manifest default to the package's `assets/` files. A supplied manifest's relative file URLs resolve against the manifest URL; use absolute file URLs when relocating a supplied manifest.

The exported manifest types describe format `1`, CPython commit `5e58eaad7c58df58dfa8ea549c87996e01dd1077`, argv0 `/cross-build/wasm32-wasip1/python.wasm`, and regular files with canonical absolute `path`, `url`, nonnegative safe integer `bytes`, and lowercase hexadecimal `sha256`. Empty regular files are included. Allowed paths are `/Lib/**`, `/cross-build/wasm32-wasip1/pybuilddir.txt`, and `/cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15/**`. The full library, actual build marker, and generated sysconfig tree are build outputs. The launcher replaces only argv element zero, preserving all user arguments.

The supplied manifest declares the payload budget. Its aggregate byte count must also be a safe integer. Each file streams into one buffer of exactly its declared size; a chunk that exceeds the remaining count is refused before copying, and early EOF is a mismatch. Up to eight downloads run together. Their assembled buffers, including completed files waiting for installation, total at most the manifest's declared sum. This excludes Fetch's transport buffers, hashing internals, the separate interpreter, and VFS storage. There is no additional fixed payload-size policy or bound on manifest JSON itself.

A terminal fetch, count, hash, interpreter, or staging failure stops new payload downloads and aborts active owned fetches. Preparation joins those downloads and body cancellation before rollback and retry. Disposal uses the same cancellation. Caller-provided source and manifest functions have no cancellation parameter and are still joined. The first failure remains primary; body cleanup failures are reported alongside it.

Existing identical regular files are borrowed. Different files, directories, and symlinks at payload file paths cause a collision; missing files use exclusive creation. Parent components must be directories. Reserve these payload paths while preparing Python: the shared filesystem does not provide an atomic tree swap against unrelated concurrent edits.

`dispose()` joins active loading and removes only files this program created whose bytes remain unchanged. It leaves directories, borrowed or changed files, and Python-created caches in the caller's tree. It never unregisters a Waffle program, removes a whole payload tree, or disposes the runtime; the package installer owns registration release. Call disposal after Python processes have stopped. If the caller already disposed its runtime, the program makes no further filesystem calls.

The payload unit tests cover loading, hashes, collisions, rollback, retries, and disposal races; launcher tests cover argv0. The browser acceptance suite separately qualifies the real build artifact and supported command slice on the pinned Waffle runtime.
