---
"@waffle-os/runtime": patch
---

If a disk mount's final commit takes longer than ten seconds, unmount returns `EIO` and leaves the mount in place for retry. Other filesystems can then process queued mutations even if storage never responds.
