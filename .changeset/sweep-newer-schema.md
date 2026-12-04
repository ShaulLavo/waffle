---
"@waffle-os/runtime": patch
---

Browser workspace removal, including the background sweep that finishes interrupted removals, no longer deletes a volume whose IndexedDB control record names a newer schema. It fails with `UNSUPPORTED_FORMAT` before changing anything and leaves the tombstone for a build that can read the volume.
