# Packed workload in the browser

Status: **Approved** (2026-12-11). The next fix PR on the family acceptance harness.

## Problem

`bun run programs:packed --workload chromium` cannot complete. It installs the packed runtime and
coreutils tarballs into a scratch consumer and runs `tools/family-workload.ts` in Chromium through
`runPackedWorkload` (`tools/family-browser-runner.ts`). Two faults stop it:

- The page creates its runtime with only `workers.fs`. Every spawn goes through the process-owner
  Worker, and the runtime's default `new URL("../process-owner-worker.ts", import.meta.url)` is not
  a URL the bundled page can load, so the owner faults on the first spawn. `programs:browser` had
  the same fault and now serves the Worker; the packed path must do the same from the installed
  tarball (`@waffle-os/runtime/workers/process-owner`).
- The workload runs with `redirectFiles: true`. `Session.outputFile` and `Session.inputFile`
  (`tools/family-acceptance.ts`, `openPathDescriptor`) open the redirected file through the
  session's blocking `FilesystemClient` (`preopen`, `resolve`, `seek`). That client waits with
  `Atomics.wait`, which a page's main thread refuses: `TypeError: Atomics.wait cannot be called in
  this context`. Bun allows the wait, so `tools/search-wasi.test.ts` passes with the same session.

## Fix

1. Design a non-blocking way to open a path into the session's descriptor table, so the opened
   file is still a descriptor the spawn codec (`createFilesystemDescriptorCodec`) can hand to a
   child. Review the design before coding.
2. Pass `workers.processOwner` on the workload page and serve the installed Worker in
   `runPackedWorkload`.
3. Set the runner's `expectedWorkers` from a real Chromium run.
4. Add the run to the Programs CI job if its time is reasonable, and lock the step in
   `packages/waffle/tooling/ci-paths.test.ts`.
