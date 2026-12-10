---
"@waffle-os/runtime": patch
---

`/proc/<pid>` names a process's program from the moment its pid is visible: `status` reports the requested executable's basename (15 bytes, as Linux `comm`), `cmdline` holds argv cut at 4,096 bytes, and `exe` appears once the program resolves and links to the file it was read from. A newline or backslash in the name prints escaped in `status`, as Linux does. An embedder names the program it runs as a root with `adoptRuntimeRoot(transport, { program })`, and that root's fork children show it. Every spawn now stages its filesystem context before the child's pid is published, and every adopted root has a filesystem context from adoption.
