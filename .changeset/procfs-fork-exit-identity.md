---
"@waffle-os/runtime": patch
---

A fork child that exits without exec keeps, in `/proc/<pid>/status`, the name and ids of the image it forked from, also after its parent execs or exits, until it is reaped. It no longer shows the parent's current program. The Node source-graph check now also counts `import { type X } from "./x.js"`, which Node's type stripping keeps as a load.
