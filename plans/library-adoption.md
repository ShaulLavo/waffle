# Library adoption

Status: items 1 and 2 are **Approved, scheduled later** (owner, 2026-12-03). Items 3 to 5 are
**Idea**: product direction is still open. Item 6 is rejected.

This plan comes from a library audit run against Waffle at `e6f15264`. The audit built and ran
probes for each candidate natively, as Wasm in Node, and as wasm2js where Waffle ships that form. It
did not run in browsers. The full report is kept at
`/work/reports/waffle-library-audit/waffle-library-audit-20261203.pdf`. Every item below must
still pass the Chromium, Firefox and WebKit matrix before it ships.

## 1. Terminal behavior from `line-discipline` (approved, later)

Port behavior and test cases from `line-discipline` 2.0.0 (MIT, `2cb0380f`) into the existing
TypeScript PTY. Don't embed the crate.

- **Why not embed:** its batch `input` call merges canonical records. For example, `a^Db\n` and
  `ab\n` return the same result, where Waffle correctly delivers two reads for the first. It has
  no destination capacity either: 128 reprint bytes produced 512 KiB of echo in the probe. A Wasm
  module per terminal would also add the memory cost ADR 005 avoids.
- **What we gain:** XON/XOFF output flow control (today, setting IXON doesn't pause output), word
  erase, UTF-8 erase, NOFLSH, reprint, and a wider termios ABI to carry these controls.
- **Keep:** `KernelPtyPair`, its bounded queues, read boundaries and readiness model.
- **Done when:** differential fixtures pass in Waffle's PTY tests. They cover non-empty VEOF,
  quoted newline, UTF-8 erase, several lines per write, full queues, NOFLSH, reprint expansion,
  mode changes, flow-control wakeups, and close-during-signal races. Copied cases keep the
  upstream attribution.
- **Order:** after the PTY lane's current C2 and C3 work.

## 2. Disk image import and export (approved, later)

An optional tool that reads ext4 images with `ext4-view` and reads and writes FAT images with
`fatfs`. Files move through Waffle's existing filesystem; the tool owns no separate storage.

- **Not a live mount.** All three filesystem crates audited use synchronous I/O, and Waffle's disk
  and driver APIs are asynchronous. The crates also lack what a POSIX mount needs. `ext4-view`
  doesn't expose inode identity. `fatfs` restricts rename and unlink of open files.
  `rust-fs-ext4` destroys an unlinked inode while it's still open.
- **Done when:** importing and exporting a real ext4 image and a real FAT image round-trips file
  bytes, names and modes through the existing filesystem in all three browsers. Hostile or
  oversized image geometry is rejected with bounded memory.
- **A writable ext4 mount** stays out of scope until the lifetime of open-but-unlinked files and
  durable writes are proven in Waffle's own filesystem.

## 3. Packet networking with `smoltcp` (idea)

A real TCP/IP stack (0BSD, no_std) for UDP, ICMP, or a virtual LAN. It adds nothing for today's
local TCP and AF_UNIX pairs, or for the outbound TCP relay. Only take this on if a product needs
packet protocols.

The work: a bounded packet device, bounded event-loop polling instead of `Interface::poll`,
Waffle-owned listener pools and monotonic tokens, staged-byte flow control across the ring, exact
errno mapping, new guest socket types for UDP and ICMP, and a packet gateway. The relay speaks a TCP
stream protocol and can't carry raw packets. Measure the artifact size change against main and
justify it. The audit lists staged acceptance criteria.

## 4. WASI Preview 2 components with `jco` (idea)

Run components as a separate, optional program profile. Transpile known packages at build time and
keep the Preview 1 route unchanged. Waffle supplies its own resource adapters. The default
`preview2-shim` doesn't fit: its async poll methods can't suspend a guest that runs without JSPI,
its sockets are unsupported, and its filesystem wrapper doesn't forward descriptor disposal.
Revisit after the program-families cutover.

## 5. Source lines in crash traces with `gimli` and `addr2line` (idea)

Crash traces already show function names. Source lines need debug data that matches the exact
optimized, rewritten code Waffle runs. That means keeping DWARF or a source map through the build
and the instruction rewrites first. A runtime parser comes after that data exists.

## 6. Rejected: `tcpip.js` 0.4.1

Probes reproduced broken peer half-close and send copies that are never freed. Bind errors are
lost and bind addresses ignored. The stack and its listeners have no teardown API. Reconsider only
against a pinned release that fixes these and passes Waffle's half-close, ownership and quota
tests.
