# Writing a process name

Status: Approved.

The filesystem kernel owns each context's image. Procfs reads the name from that image
for `comm`, `stat` and `status`, and keeps it when a context exits. Today the mount refuses
every write before procfs sees it. Make read-only a property of the other procfs entries
and keep the mount's own read-only flag binding on every entry. Namespace and metadata
mutations still fail in the driver.

## Threat Model & Non-Goals

A process can open a file by another name, inherit its parent's descriptor or use a
descriptor after exec. Check the writer's current kernel context on each write. Neither
the opener nor a pid supplied by the guest identifies the writer. Replace only the
writer's image record, since a fork can share the old record. Preserve argv and the
executable. This change adds no thread names, new imports or writable sysctls.

## Prior art

Linux [comm_write](https://github.com/torvalds/linux/blob/v6.18/fs/proc/base.c)
checks the thread group at write time, keeps at most 15 bytes up to the first NUL and
returns the original count. [gVisor](https://github.com/google/gvisor/blob/c872f43d235bd46711bfe60a11b57f7ba148cf51/pkg/sentry/fsimpl/proc/task_files.go)
uses a writable dynamic file for the same operation. Use that division here. A framed
write sets one name regardless of how many frames arrive. Ordinary file writes keep
their storage and offset rules. No external filesystem library owns Waffle's caller
identity or image records.

## Delivery and verification

Ship this separately from the procfs link changes. Compare the kernel and guest writes
with three native Linux runs. Check a fork, inherited descriptors, exit and reap, a
read-only bind and unchanged sibling entries. Run the package, quality, programs,
unit and libc checks and compare runtime sizes. There is no change to the file copy loop.
