---
"@waffle-os/runtime": patch
---

Complete Phase 5 of the Waffle VFS architecture cutover and bound browser workspace IndexedDB deletion:

- Route the browser runtime, WASI Preview 1 adapter, thread service, Unix domain socket scopes, cooperative takeover, and standalone `@waffle-os/runtime/workspaces` API through the single kernel-worker VFS (`packages/waffle/vfs/`) and remove the legacy `fs/` and `search/` implementations.
- Bound `indexedDB.deleteDatabase` in `@waffle-os/runtime/workspaces` (`workspaces.remove(id, { timeoutMs })` and `BrowserWorkspacesOptions.deleteTimeoutMs`, default 1000 ms). When Firefox holds a closed page's IndexedDB connection after releasing its Web Lock, `workspaces.remove` returns `{ status: "queued", settled }` once `onblocked` fires or the bound elapses while keeping the exclusive workspace lock held and the workspace tombstoned until native deletion completes.
- Fix strict DOM consumer typechecking (`Uint8Array<ArrayBuffer>` for `crypto.getRandomValues` in `vfs/devfs.ts` and `vfs/diskfs/public-ops.ts`), handle `SharedArrayBuffer`-backed `/dev/urandom` reads safely, and widen `tsconfig.dom-consumer.json` to cover all public runtime and VFS entry points.
