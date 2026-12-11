---
"@waffle-os/runtime": patch
---

A program can now be prepared at build time. `wafflify process --receipt` instruments the program and writes a receipt; register the bytes together with that receipt as `prepared` on a source `ProgramDefinition` or a `PackageProgram`. The loader checks the bytes and their profile against the receipt and compiles them without the load-time interrupt rewrite. A mismatched or malformed receipt, or one from another tool revision, fails with `ENOEXEC`. Symbol sidecars now bind through the module's function map, the same way for prepared and rewritten modules. `AdmittedModuleDiagnostics` replaces `originalImports`, `originalDefinitions` and `addedImports` with that map, `functions`.
