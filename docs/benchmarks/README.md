# Benchmark data

`filesystem-persistence-opfs-2026-10-17.json` is one raw measurement run (2026-10-17, Apple M1, Bun 1.4.2, a synthetic corpus of 10,003 files). It is data, not documentation, and no public page quotes it. bun-wasm links to it by URL, so it stays at this path.

## VFS benchmark

`bun run bench:vfs` measures the filesystem kernel alone. It bundles the real kernel Worker
(`browser/fs-worker.ts`), opens it through `SharedFilesystem` on IndexedDB and on OPFS, and runs a
stock preview1 guest (`tooling/vfs-guest.ts`) in a guest Worker over a real guest lane. Every
session uses a fresh browser profile on the scratch disk, so storage writes reach the real disk.

Each backend runs five sessions per run, each in its own profile. `project` chains `install`,
`vite`, `scan` and `reopen`, which build on each other. `edit`, `hot` and `save` each start on an
empty volume. These isolated cells make up the headline and the comparison gate, because nothing
one workload leaves in the storage engine (IndexedDB's LevelDB files and their compactions, OPFS
files) can move another. The fifth session, `mixed`, runs every workload back to back in one
profile, the way a user session does. Its table is reported but not gated: on IndexedDB, a workload
that issues fewer reads can shift LevelDB's compaction schedule and stall a later workload's strict
commit.

| Workload  | What it does                                                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install` | A vite-react `bun install` as bun-wasm performs it: 476 files and 46.5 MB extracted into a `/tmp` cache, copied into `node_modules`, then cleaned (93 MB written) |
| `vite`    | Dev-server startup over that tree: a resolver miss, a stat and a read for every file, then the pre-bundled dependency cache                                       |
| `scan`    | A recursive listing with a stat of every entry                                                                                                                    |
| `reopen`  | Dispose the kernel, start a new one on the same workspace, and read the lockfile and every package manifest                                                       |
| `edit`    | 32 scattered 4 KiB writes to a 64 MiB file the reopened kernel has never read, then fsync                                                                         |
| `hot`     | 2,000 stats and 1 KiB reads and 1,000 appends on files the kernel holds                                                                                           |
| `save`    | 40 editor saves: write a 16 KiB temporary file, fsync it, rename it over the target, fsync the directory                                                          |

Times are the guest's view of each workload, except `reopen`, which the page times from kernel
start. `settle` is the time a following whole-runtime sync takes to make the workload durable, and
`+settle` is the median of workload plus settle, so a commit that moves across the workload's end
stays visible. Neither is part of the headline. `save` also reports its write, fsync, rename and
directory-sync phases. The headline is the geometric mean of the isolated per-workload medians
across both backends. An interrupted run (SIGINT, SIGTERM, SIGHUP or the run deadline) closes its browser and
removes its profile and scratch directory before it exits.

Compare two revisions in one session with `--base <checkout>`: the bench builds the kernel Worker
and its page and guest code from each checkout, alternates their order run by run, checks that both
made the same preview1 calls and moved the same bytes, and reports each workload's median of paired ratios, their range and
their geometric mean. Options: `--runs`, `--warmup`, `--backend`, `--browser`, `--port` and `--json`.
