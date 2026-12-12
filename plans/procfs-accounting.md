# Process counters in procfs

Status: **Approved**

The filesystem already maps each root's process directory read-only. The process layer owns
the rows, devfs maps the terminal table by filesystem context, and the kernel clock supplies
boot time. Extend those sources. A second process list or a request back to a blocked process
would add a lifecycle to synchronize and could deadlock a read of `/proc/self`.

## Threat model and non-goals

A memory sample can race exit, exec, collection or slot reuse. The directory, slot, PID and
image generation identify a logical address space. The private sampler derives that identity
from its bootstrap before calling executor hooks. Row publication opens the first image.
Successful exec replaces the tagged count before the new context becomes visible. A failed
exec keeps the same identity. The sampler can only increase the count using a whole-word CAS
with its own tag. After 32,767 images for one PID, reporting closes without wrapping. Each new
word extends the declared row and its reservation. A capture includes the new words in the
existing validation. Terminal reads must reject stale associations when a pair is recycled.
No guest receives a directory or another process's memory. Counters give programs a view of
their virtual machine. Physical residency, hardware CPU usage, page faults and changes to the
page reservation policy or `meminfo` are outside this work.

## Prior art

[Linux array.c](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/fs/proc/array.c)
defines the units, terminal fields and child CPU totals. Like
[gVisor task_files.go](https://github.com/google/gvisor/blob/c872f43d235bd46711bfe60a11b57f7ba148cf51/pkg/sentry/fsimpl/proc/task_files.go#L930-L937),
report zero for unknown memory categories. Use the existing Wasm memory sampler, terminal
controller and kernel clock. Host libraries such as procps can check the output but see only
host tasks when asked to measure usage themselves.

## Changes and verification

1. Publish linear pages on bind and observed growth. Raw Wasm `memory.grow` bypasses the
   process owner. The existing sampler observes it at import boundaries. Publish a size only
   when it changes, excluding fork snapshot bytes. Clear the size before the successor
   context appears. A zombie has no address space. Typed members can have private memories.
   Their diagnostic samples stay separate. WASI threads use the same leader transport and
   shared memory. Hold the leader in one supervised wait and verify that `statm` sees growth
   when the secondary calls the host, before either image can exit.
2. Publish the controlling slot on assignment and detach, and the foreground group in the
   charged terminal table. Resolve the target's table through devfs's mapping. Exercise
   inherited and detached terminals and procps selection.
3. Account running time at waits and exit, carry joined child totals, retain machine totals
   past reap, and sample runnable tasks with the kernel clock and Linux load decay. Test the
   arithmetic with a controlled clock.

For each change, compare a C program's normalized observations on Linux and Waffle, test
capture invalidation and reuse, and verify the charged allocation. Run the package quality,
unit, program and libc checks and compare runtime sizes. Keep new work off unchanged memory
samples. No separate polling loop for process memory.

## CPU time and load

Each executing image measures active wall time between entry, synchronous waits and exit. A
dedicated word extends its charged park lane. The image publishes cumulative ticks and rings
the existing doorbell only on a change. The process owner reads each sample during its lane
scan and once at retirement. It adds only the unreported delta, so threads and successive
images contribute to one process. Each process slot also carries its lifetime total across
reuse. Procfs folds those totals by slot into CPU counters and saves them when a root leaves.
There is no reliable way to split time inside the engine from time in the kernel. Report the
estimate as user time and leave system time at zero.

Only a consuming wait credits the original live parent. The collector takes the child's totals
before claiming the row and adds them only if it wins. A peek, automatic removal and orphan
cleanup earn no credit. This follows Linux's
[wait_task_zombie](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/kernel/exit.c)
and gVisor's joined child accounting. The kernel samples runnable rows every five seconds while
directories are mapped. The decay periods follow
[Linux loadavg.c](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/kernel/sched/loadavg.c).
Exercise missing and duplicate samples, exec, thread exit, reaping, orphan cleanup, slot reuse
and delayed clock turns. No CPU clock is read on ordinary host calls that do not wait.

## Runnable tasks

At each sample the filesystem kernel already has the full park lanes of attached guests.
Extend each lane by one charged 32-bit word. The guest records its filesystem lane ID while
running, its negative while parked and zero before entry and at exit. The sign distinguishes
the two states without another message to the process owner. Count a lane only when its ID
matches, its current attachment is live and its base context still has the same incarnation.
This excludes aliases of a lane, retired attachments, short wake words and inactive images.

The dispatcher supplies task counts by context. Intersect them with the process directory at
sample time. Distinct execution lanes for a shared address space each contribute one task,
including the sibling lanes in #1390. Blocked tasks stay in the denominator. A process with no
measured image counts once and contributes no runnable task. A stopped or exited row never
contributes a runnable task. Use this one count for load, the current running fraction and
`procs_running`, following [Linux loadavg.c](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/fs/proc/loadavg.c).

Hold a real network reply, release it into a busy loop and hold a ring wait. Check the three
load outputs on a controlled clock and verify stale and duplicate mappings cannot increase
them. Measure the existing doorbell scan cost on a paired pipe workload before changing any
wake policy. See [Task state in procfs](procfs-task-state.md) for individual waits.

## Terminal state between exit and reap

Linux keeps a non-leader's terminal in `signal->tty` through zombie state
([array.c](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/fs/proc/array.c)).
Three Linux runs with `waitid(WNOWAIT)` showed the inherited slave and foreground group until
session detach or master hangup. Reattaching the same session to the same slot left the zombie
detached. The existing controlling-terminal controller already tracks numeric associations.
Keep those for published zombies so detach can clear them, and drop all descriptor holds and
waiters as before. Procfs can use the live session leader's devfs mapping after the child's own
context leaves. It must never retain a terminal handle, mapping or filesystem lane for a zombie.
Test live inheritance, exit, detach, hangup and reuse with a spawned guest. Reap removes the row.
