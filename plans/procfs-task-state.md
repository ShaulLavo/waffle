# Task state in procfs

Status: **Approved**

## Prior art

[Linux array.c](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/fs/proc/array.c#L466-L544)
takes the state of the task named by the file. Three Linux 7.2 runs with two pthreads
confirmed that the process follows its leader even when only the sibling runs. The process
reports zero for `wchan` while the group has multiple members. A sleeping task reports one.
Like [gVisor](https://github.com/google/gvisor/blob/c872f43d235bd46711bfe60a11b57f7ba148cf51/pkg/sentry/kernel/task_sched.go#L349-L390),
report a new task and a task executing its own read as running. Procps can consume these
files, but a host library cannot observe which Wasm image is waiting.

## Ownership and startup

The directory owns membership. Its anchor supplies exit and job control. The existing
group walk also identifies the selected task's execution row and context, including a
typed thread's separate row. At secondary image binding the owner copies its public task
id into one new word at the end of the private park lane before granting entry. Zero
identifies the row's main image once granted. The existing reservation grows by four
bytes per image. No new backing, messages, timers or guest imports are needed.
Retirement removes membership without retagging the old lane. The stop witness still
releases the image.

The dispatcher already checks the current attachment, context incarnation and signed
lane id for load. Use the same checks for a state read. Match the selected task in the
active context, including a private fork child borrowing a lane. Keep load charged to
the base context. A guest parks while the kernel serves its own read. The request's
existing abort signal identifies that exact reader even on a shared descriptor.

## Precedence and validation

1. Exit wins (`Z`). A completed group stop gives `T` and a pending stop gives `S`.
2. Otherwise a matching parked image gives `S`. The executing reader, a running image
   and a task with no active sample give `R`. Never use a borrowed program's activity.
3. Check the selected context, leader and membership again around the state sample.
   Retry a changed capture, with the existing eight-attempt limit and `EAGAIN`.
   One open description retains the rendered bytes through partial reads.

## Threat model and non-goals

A wait can end during a read. Exec can overlap retirement, and cloned park handles can
outlive a task. A stale lane must neither restore membership nor stand in for a successor.
The private word grants no authority. This change does not classify uninterruptible
waits, expose task ids through a syscall, change names or alter scheduling and load.

## Delivery and checks

Ship the identity binding, read path and conformance tests together. Remove the blocked
task exception from the VFS guide. Compare Linux and guest reads, including wake,
partial reads, groups, stop, fork, exec, exit and reap. Exercise stale lanes and capture
churn, check the layout and reservation lifetime, and compare package sizes and complexity
against the base. The wait and wake paths keep their existing writes.
