import type { GuestIO } from "../vfs-guest.ts";

/**
 * Guest-side VFS workloads. Each one runs inside a guest Worker as a stock preview1 program
 * (tooling/vfs-guest.ts) over the real kernel Worker. Trees are generated from a fixed seed, so
 * every arm and every run does exactly the same operations.
 */

/** A step the page asks the guest to run. Only steps listed in `TIMED` count toward results. */
export type GuestStep =
  | "install"
  | "vite"
  | "scan"
  | "reopen"
  | "huge-setup"
  | "edit"
  | "hot-setup"
  | "hot"
  | "save-setup"
  | "save";

export interface StepResult {
  readonly bytes: number;
  /** Per-operation latencies for steps whose single operations matter (`save`). */
  readonly samples?: readonly number[];
  /** Total milliseconds per phase, for steps whose phases wait on different things (`save`). */
  readonly phases?: Readonly<Record<string, number>>;
}

const APP = "/work/app";
const MODULES = `${APP}/node_modules`;

/** mulberry32: a small seeded generator, so trees are identical across arms. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Shared text-like content; files are slices of it, so no per-file allocation is timed. It must
 * hold the largest fixture file (the 15.8 MB Wasm binding) whole.
 */
const CONTENT = (() => {
  const unit = new TextEncoder().encode("export const value = 1; // waffle vfs bench\n");
  const bytes = new Uint8Array(16 << 20);
  for (let offset = 0; offset < bytes.length; offset += unit.length)
    bytes.set(unit.subarray(0, bytes.length - offset), offset);
  return bytes;
})();

/** `size` bytes of content; throws rather than return a short slice. */
function content(size: number, offset = 0): Uint8Array {
  if (size > CONTENT.length) throw new Error(`Fixture file of ${size} B exceeds the content pool`);
  const start = offset % (CONTENT.length - size + 1);
  return CONTENT.subarray(start, start + size);
}

interface TreeFile {
  readonly path: string;
  readonly size: number;
}

interface Package {
  readonly name: string;
  readonly dirs: readonly string[];
  readonly files: readonly TreeFile[];
}

/**
 * A vite-react `bun install` as the bun-wasm sandbox performs it (kernel trace, 2026-12-03, in
 * /work/reports/vfs-perf/SPEED-DESIGN.md): 476 files and 46.5 MB in 22 packages, sizes from the
 * real tree as a power-of-two histogram (bucket b holds sizes in [2^(b-1), 2^b)) plus the two
 * Wasm bindings, rolldown and lightningcss.
 */
const INSTALL_SHAPE = {
  packages: 22,
  subdirs: ["dist", "lib", "types"],
  sizeBuckets: [
    [4, 4],
    [5, 3],
    [6, 9],
    [7, 17],
    [8, 30],
    [9, 25],
    [10, 49],
    [11, 86],
    [12, 47],
    [13, 51],
    [14, 49],
    [15, 19],
    [16, 23],
    [17, 11],
    [18, 10],
    [19, 13],
    [20, 3],
    [21, 3],
  ],
  wasm: [12_080_428, 15_844_785],
  bins: 4,
} as const;

function shuffledSizes(random: () => number): number[] {
  const sizes: number[] = [];
  for (const [bucket, count] of INSTALL_SHAPE.sizeBuckets) {
    for (let i = 0; i < count; i++) {
      const low = 2 ** (bucket - 1);
      sizes.push(Math.floor(low + random() * low));
    }
  }
  for (let i = sizes.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [sizes[i], sizes[j]] = [sizes[j]!, sizes[i]!];
  }
  return sizes;
}

/** Package-relative trees; `install` places each in the extraction cache, then in node_modules. */
function buildPackages(seed: number): Package[] {
  const sizes = shuffledSizes(rng(seed));
  const packages = Array.from({ length: INSTALL_SHAPE.packages }, (_, index) => ({
    name: `pkg-${index.toString().padStart(2, "0")}`,
    dirs: INSTALL_SHAPE.subdirs.slice(),
    files: [{ path: "package.json", size: 1200 }] as TreeFile[],
  }));
  for (const [index, size] of sizes.entries()) {
    const pkg = packages[index % packages.length]!;
    const dir = index % 4 === 0 ? "" : `${pkg.dirs[index % pkg.dirs.length]}/`;
    pkg.files.push({ path: `${dir}file-${index}.js`, size });
  }
  for (const [index, size] of INSTALL_SHAPE.wasm.entries()) {
    packages[index]!.files.push({ path: `binding-${index}.wasm`, size });
  }
  return packages;
}

const PACKAGES = buildPackages(0x57414646);
const CACHE = "/tmp/bun-cache";

/** A resolver probe that must miss with ENOENT (preview1 errno 44); anything else is a fault. */
async function expectMissing(io: GuestIO, path: string): Promise<void> {
  const found = await io.stat(path).then(
    () => true,
    (error: { errno?: number }) => {
      if (error.errno !== 44) throw error;
      return false;
    },
  );
  if (found) throw new Error(`${path}: the resolver probe expected ENOENT but found a file`);
}

/** `mkdir` that accepts an existing directory (preview1 EEXIST is 20). */
async function ensureDir(io: GuestIO, path: string): Promise<void> {
  await io.mkdir(path).catch((error: { errno?: number }) => {
    if (error.errno !== 20) throw error;
  });
}

async function writeTree(io: GuestIO, root: string, pkg: Package, read?: string): Promise<number> {
  await io.mkdir(root);
  for (const dir of pkg.dirs) await io.mkdir(`${root}/${dir}`);
  let bytes = 0;
  for (const [index, file] of pkg.files.entries()) {
    const data = read ? await io.read(`${read}/${file.path}`) : content(file.size, index * 4099);
    if (data.byteLength !== file.size) {
      throw new Error(`${root}/${file.path}: ${data.byteLength} B, expected ${file.size} B`);
    }
    await io.write(`${root}/${file.path}`, data);
    bytes += data.byteLength;
  }
  return bytes;
}

/**
 * bun-wasm extracts each tarball into a scratch cache on the `/tmp` tmpfs, renames it into
 * place, copies it into node_modules on the workspace disk, links bins, writes the lockfile,
 * and removes the scratch cache.
 */
async function install(io: GuestIO): Promise<StepResult> {
  await ensureDir(io, "/work");
  for (const dir of [APP, MODULES, `${MODULES}/.bin`, CACHE]) await io.mkdir(dir);
  let bytes = 0;
  for (const pkg of PACKAGES) {
    bytes += await writeTree(io, `${CACHE}/${pkg.name}.tmp`, pkg);
    await io.rename(`${CACHE}/${pkg.name}.tmp`, `${CACHE}/${pkg.name}`);
  }
  for (const pkg of PACKAGES) {
    bytes += await writeTree(io, `${MODULES}/${pkg.name}`, pkg, `${CACHE}/${pkg.name}`);
  }
  for (let index = 0; index < INSTALL_SHAPE.bins; index++) {
    await io.symlink(`../${PACKAGES[index]!.name}/package.json`, `${MODULES}/.bin/tool-${index}`);
  }
  await io.write(`${APP}/bun.lock.tmp`, content(24_000));
  await io.rename(`${APP}/bun.lock.tmp`, `${APP}/bun.lock`);
  await io.remove(CACHE);
  return { bytes: bytes + 24_000 };
}

/**
 * Dev-server startup: resolve and read every module of the dependency graph, with one
 * resolver miss per module, read both Wasm bindings, then write the pre-bundled dependency
 * cache into a temporary directory and rename it into place.
 */
async function vite(io: GuestIO): Promise<StepResult> {
  let bytes = 0;
  for (const pkg of PACKAGES) {
    for (const file of pkg.files) {
      const path = `${MODULES}/${pkg.name}/${file.path}`;
      if (file.path.endsWith(".js")) await expectMissing(io, `${path.slice(0, -3)}.ts`);
      await io.stat(path);
      bytes += (await io.read(path)).byteLength;
    }
  }
  const temp = `${MODULES}/.vite/deps_temp`;
  await io.mkdir(`${MODULES}/.vite`);
  await io.mkdir(temp);
  for (let index = 0; index < 14; index++) {
    const size = 2_000 + ((index * 7919) % 40_000);
    await io.write(`${temp}/chunk-${index}.js`, content(size, index * 31));
    bytes += size;
  }
  await io.write(`${temp}/_metadata.json`, content(6_000));
  await io.rename(temp, `${MODULES}/.vite/deps`);
  return { bytes: bytes + 6_000 };
}

/** A recursive listing with a stat of every entry, as a watcher crawl or `git status` does. */
async function scan(io: GuestIO): Promise<StepResult> {
  const pending = [APP];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const name of await io.readdir(dir)) {
      const path = `${dir}/${name}`;
      if ((await io.stat(path)).directory) pending.push(path);
    }
  }
  return { bytes: 0 };
}

/** First work after a cold reopen: the app manifest, lockfile and every package manifest. */
async function reopen(io: GuestIO): Promise<StepResult> {
  let bytes = (await io.read(`${APP}/bun.lock`)).byteLength;
  for (const pkg of PACKAGES)
    bytes += (await io.read(`${MODULES}/${pkg.name}/package.json`)).byteLength;
  return { bytes };
}

const HUGE = "/work/data/huge.bin";
const HUGE_BYTES = 64 << 20;
const EDIT_BYTES = 4096;

async function hugeSetup(io: GuestIO): Promise<StepResult> {
  await ensureDir(io, "/work");
  await io.mkdir("/work/data");
  const chunk = 1 << 20;
  for (let offset = 0; offset < HUGE_BYTES; offset += chunk) {
    await io.write(HUGE, content(chunk, offset), offset);
  }
  return { bytes: HUGE_BYTES };
}

/** Page-sized edits scattered through a huge file the kernel has never read, then fsync. */
async function edit(io: GuestIO): Promise<StepResult> {
  const random = rng(0xed17);
  for (let index = 0; index < 32; index++) {
    const page = Math.floor(random() * (HUGE_BYTES / EDIT_BYTES));
    await io.write(HUGE, content(EDIT_BYTES, index * 97), page * EDIT_BYTES);
  }
  await io.barrier(HUGE);
  return { bytes: 32 * EDIT_BYTES };
}

const HOT = "/work/hot";
const HOT_FILES = 200;

async function hotSetup(io: GuestIO): Promise<StepResult> {
  await ensureDir(io, "/work");
  await io.mkdir(HOT);
  for (let index = 0; index < HOT_FILES; index++) {
    await io.write(`${HOT}/f-${index}.txt`, content(1024, index));
  }
  return { bytes: HOT_FILES * 1024 };
}

/** Hot metadata and small-file traffic on files the kernel already holds. */
async function hot(io: GuestIO): Promise<StepResult> {
  let bytes = 0;
  for (let index = 0; index < 2000; index++) {
    await io.stat(`${HOT}/f-${(index * 7) % HOT_FILES}.txt`);
    bytes += (await io.read(`${HOT}/f-${(index * 13) % HOT_FILES}.txt`)).byteLength;
    if (index % 2 === 0) await io.append(`${HOT}/log.txt`, content(128, index));
  }
  return { bytes: bytes + 1000 * 128 };
}

/** The directory `save` writes under, for a session that starts on an empty volume. */
async function saveSetup(io: GuestIO): Promise<StepResult> {
  await ensureDir(io, "/work");
  return { bytes: 0 };
}

/**
 * Editor-style durable saves: write a temporary file, fsync it, rename it over the target, then
 * sync the directory so the rename itself is durable before the save counts as done.
 */
async function save(io: GuestIO): Promise<StepResult> {
  await io.mkdir("/work/doc");
  const samples: number[] = [];
  const phases = { write: 0, fsync: 0, rename: 0, dirsync: 0 };
  for (let index = 0; index < 40; index++) {
    const started = performance.now();
    await io.write("/work/doc/.main.ts.swp", content(16_384, index * 101));
    const written = performance.now();
    await io.barrier("/work/doc/.main.ts.swp");
    const synced = performance.now();
    await io.rename("/work/doc/.main.ts.swp", "/work/doc/main.ts");
    const renamed = performance.now();
    await io.syncDirectory("/work/doc");
    const durable = performance.now();
    phases.write += written - started;
    phases.fsync += synced - written;
    phases.rename += renamed - synced;
    phases.dirsync += durable - renamed;
    samples.push(durable - started);
  }
  return { bytes: 40 * 16_384, samples, phases };
}

export const STEPS: Record<GuestStep, (io: GuestIO) => Promise<StepResult>> = {
  install,
  vite,
  scan,
  reopen,
  "huge-setup": hugeSetup,
  edit,
  "hot-setup": hotSetup,
  hot,
  "save-setup": saveSetup,
  save,
};
