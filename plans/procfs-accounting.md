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
   Their diagnostic samples stay separate. The dedicated WASI threads launcher has no sampler.
   With the shared Preview 1 launcher in #1390, both main and secondary images have samples
   and use the same leader transport for the same shared memory. Verify growth from a secondary
   image at that cutover.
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
