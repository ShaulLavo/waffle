---
"@waffle-os/runtime": patch
---

Disposing a runtime now returns at once the shared-memory charges whose backing is provably unmapped: lanes, arenas and control buffers that went only to the runtime's own Workers, idle or retired groups, and admission headroom. Before, they stayed charged until a `FinalizationRegistry` callback ran, and ECMAScript never promises one will. On a bounded `sharedMemory` declaration, a runtime disposed and created again could find its budget still full and refuse new allocations. Buffers handed out beyond the runtime, a group still waiting for a member's exit, and everything after the filesystem's Workers failed to stop keep their charges. A native allocation refusal that backing awaiting collection could explain no longer lowers the page cap for good.
