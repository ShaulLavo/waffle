---
"@waffle-os/runtime": patch
---

Disposing a runtime now returns its shared-memory charges at once. Before, every lane, arena and control buffer stayed charged until a `FinalizationRegistry` callback ran, and ECMAScript never promises one will. On a bounded `sharedMemory` declaration, a runtime disposed and created again could find its budget still full and refuse new allocations. Group memory handed to the application through `MemoryGroupHandle.buffer()` still waits for collection.
