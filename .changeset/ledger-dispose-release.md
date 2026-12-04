---
"@waffle-os/runtime": patch
---

Disposing a runtime now returns at once the shared-memory charges whose backing is provably unmapped: filesystem lanes and request arenas that went only to the runtime's own Workers, idle or retired groups whose every member proved its exit, and admission headroom. Before, they stayed charged until a `FinalizationRegistry` callback ran, and ECMAScript never promises one will. On a bounded `sharedMemory` declaration, a runtime disposed and created again could find its budget still full and refuse new allocations. Control buffers, pipe registries, buffers handed out beyond the runtime, each group buffer `MemoryGroupHandle.buffer()` returned, a group with a member that never proved its exit, and everything after the filesystem's Workers failed to stop, at disposal or at startup, keep their charges. A native allocation refusal that backing awaiting collection could explain no longer lowers the page cap for good.
