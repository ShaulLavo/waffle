---
"@waffle-os/runtime": patch
---

The Node source-graph check now also counts `import { type X } from "./x.js"`, which Node's type stripping keeps as a load.
