# Troubleshooting

Match the error message you see, then apply the fix.

## `SharedArrayBuffer is not defined` or `Page runtime requires SharedArrayBuffer and cross-origin isolation`

The page is not cross-origin isolated. Waffle requires `SharedArrayBuffer` and dedicated module workers.

1. Run `crossOriginIsolated` in the browser console. It must print `true`.
2. Send these headers on the document response (including `304 Not Modified` responses for Safari):
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`
   - `Cross-Origin-Resource-Policy: same-origin`
3. In Vite, add `waffle()` from `@waffle-os/runtime/vite` to `vite.config.ts` to configure these headers automatically.
4. Serve over HTTPS or `localhost`. A `file://` URL has no HTTP headers.
5. Call `probeRuntimeSupport()` from `@waffle-os/runtime` before `createRuntime()` if you want to show a fallback UI instead of throwing.

## `Filesystem worker failed: uncaught error`

`runtime.filesystem.state.status` is `"failed"` and filesystem calls reject. The filesystem worker did not boot.

1. Open the browser Network tab and check for a 404 or MIME error on the worker URL.
2. In Vite, ensure `waffle()` from `@waffle-os/runtime/vite` is enabled so Vite does not strip `new Worker(new URL(..., import.meta.url))` during `optimizeDeps` or split worker chunks on WebKit.
3. In non-Vite bundlers (`Bun.build`, `esbuild`), build an entry containing `import "@waffle-os/runtime/workers/fs";` and pass its served URL in `createRuntime({ workers: { fs: "/fs-worker.js" } })`.

## `Cannot find module .../packages/waffle/dist/...` (Node only)

This happens in Node when `bun install` blocked Waffle's `prepare` script, so `dist/` was never emitted. Browser bundlers read TypeScript source directly.

Add `"trustedDependencies": ["@waffle-os/runtime"]` to `package.json`, or run:

```sh
bun pm trust @waffle-os/runtime
```

## `A live page runtime already owns this page`

A page may own only one live runtime at a time. You called `createRuntime()` again before `await runtime.dispose()` settled (common during Hot Module Replacement). Await disposal before constructing the replacement runtime.

## `Program name must be an absolute canonical file path`

`registerProgram("tool", ...)` rejects bare names and relative paths. Pass an absolute canonical path such as `/usr/bin/tool`, and write a regular executable file at that path with `runtime.filesystem.writeFile(path, marker, { mode: 0o755 })` before spawning. If you use `runtime.programs.onDemand(...)` or `installPrograms(...)`, Waffle creates the executable marker file automatically.

## A spawn ends with `start-failed`

Inspect `exit.error`:

| `error`   | Meaning                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `ENOENT`  | No file exists at the executable path (shell status 127).                                                                            |
| `EACCES`  | The path is a directory, a non-executable regular file (missing execute mode such as `0o755`), or a target refused by launchability or command-root policy (shell status 126). |
| `ENOEXEC` | Downloaded bytes were not valid WebAssembly.                                                                                         |
| `EIO`     | A URL fetch failed or the adapter launcher threw.                                                                                    |
| `ENOMEM`  | Shared-memory admission or Wasm memory allocation was refused (common on Safari if declared maximums exceed the address-space cage). |

See [Host ABI](host-abi.md) for all startup error codes and [Shared-memory reservations](shared-memory.md) for Safari sizing guidance.

## A spawn hangs during startup

Call `(await runtime.processes()).startStates()` while it waits. Each row reports the `step` where startup paused and its timestamp. See [Process observation](process-observation.md#start-states).

## Files disappear after a page reload

The default filesystem is in memory. Set `filesystem: { storage: "indexeddb", name: "my-workspace" }` to persist files, and call `flush()` or `writeFileDurable()` before closing the runtime. See [Persist the filesystem](guides/persist-the-filesystem.md).

## `VfsError` with code `WORKSPACE_BUSY`

Another runtime, usually in another tab, owns the workspace. Close that runtime first, or set `filesystem.onBusy` to `"wait"` so startup waits for the lease. Tabs cannot share a live workspace. See [Storage ownership](storage.md).

## `VfsError` with code `UNSUPPORTED_FORMAT`

The workspace was saved by the filesystem Waffle used before diskfs. Waffle does not read or migrate that format and leaves the data untouched. Delete the old IndexedDB database or OPFS directory, or open a different `filesystem.name`. See [Filesystem storage](vfs.md#formats).
