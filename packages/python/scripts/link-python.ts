import { resolve } from "node:path";
import { compilePythonWasi, familyTargetRoot, withPythonWorkspace } from "./build-python.ts";

// Configures, compiles and links python.wasm against the pinned Waffle sysroot and verifies the
// guest, without staging or qualifying an artifact. CPython's configure decides from the sysroot
// which libc functions the interpreter calls, so only a real configure and link shows whether a
// sysroot or recipe change still links; CI runs this whenever one of them changes.
const work = resolve(process.argv[2] ?? familyTargetRoot);
await withPythonWorkspace(work, async (scratch) => {
  await compilePythonWasi(scratch);
});
console.log("Linked and verified python.wasm against the pinned Waffle sysroot");
