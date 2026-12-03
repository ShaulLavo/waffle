# Filesystem startup observation

`createRuntime({ onStartupStage(stage, detail) {} })` reports filesystem startup on the page. The current `SharedFilesystem` implementation emits `opening`, then `ready` or `failed`. On failure, `detail` is the mapped error. The `RuntimeStartupStage` type also declares `lock-acquired` and `storage-ready`; the current page implementation does not emit them.

`runtime.filesystem.ready(signal)` resolves when the kernel worker is ready and rejects on startup failure or abort. The filesystem state reports startup and disposal status through `onStateChange`. Persistent storage records `lockGrantedAt` when readiness is reported. Dispose the runtime when finished.
