import { describe, expect, test } from "bun:test";
import {
  assertSameWork,
  summarize,
  type RunRecord,
  type Sequence,
} from "../tooling/vfs-bench/analysis.ts";
import { STEPS } from "../tooling/vfs-bench/workloads.ts";
import type { GuestIO } from "../tooling/vfs-guest.ts";

type Call = readonly [string, string, number?];

/** An in-memory stand-in for the preview1 guest, recording each call the workloads make. */
class FakeGuest {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(["/", "/tmp"]);
  readonly calls: Call[] = [];
  /** What a stat of a missing path throws; preview1 ENOENT is 44. */
  missingErrno = 44;
  /** Paths whose stat succeeds as an empty file even though nothing was written there. */
  readonly phantoms = new Set<string>();

  async mkdir(path: string): Promise<void> {
    this.calls.push(["mkdir", path]);
    if (this.dirs.has(path)) throw Object.assign(new Error("EEXIST"), { errno: 20 });
    this.dirs.add(path);
  }
  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.calls.push(["write", path, bytes.byteLength]);
    this.files.set(path, bytes);
  }
  async append(path: string, bytes: Uint8Array): Promise<void> {
    this.calls.push(["append", path, bytes.byteLength]);
  }
  async read(path: string): Promise<Uint8Array> {
    this.calls.push(["read", path]);
    const bytes = this.files.get(path);
    if (!bytes) throw Object.assign(new Error(`ENOENT ${path}`), { errno: 44 });
    return bytes;
  }
  async stat(path: string): Promise<{ size: number; directory: boolean }> {
    this.calls.push(["stat", path]);
    if (this.dirs.has(path)) return { size: 0, directory: true };
    const bytes = this.files.get(path) ?? (this.phantoms.has(path) ? new Uint8Array() : undefined);
    if (!bytes)
      throw Object.assign(new Error(`stat ${path}: errno ${this.missingErrno}`), {
        errno: this.missingErrno,
      });
    return { size: bytes.byteLength, directory: false };
  }
  async rename(from: string, to: string): Promise<void> {
    this.calls.push(["rename", `${from} -> ${to}`]);
    this.moveTree(from, to);
  }
  async symlink(target: string, path: string): Promise<void> {
    this.calls.push(["symlink", `${path} -> ${target}`]);
  }
  async remove(path: string): Promise<void> {
    this.calls.push(["remove", path]);
    for (const key of Array.from(this.files.keys()))
      if (key.startsWith(`${path}/`)) this.files.delete(key);
    for (const key of Array.from(this.dirs))
      if (key === path || key.startsWith(`${path}/`)) this.dirs.delete(key);
  }
  async barrier(path?: string): Promise<void> {
    this.calls.push(["barrier", path ?? "/"]);
  }
  async syncDirectory(path: string): Promise<void> {
    this.calls.push(["syncDirectory", path]);
  }

  private moveTree(from: string, to: string): void {
    const file = this.files.get(from);
    if (file) {
      this.files.delete(from);
      this.files.set(to, file);
      return;
    }
    for (const key of Array.from(this.files.keys())) {
      if (!key.startsWith(`${from}/`)) continue;
      this.files.set(`${to}${key.slice(from.length)}`, this.files.get(key)!);
      this.files.delete(key);
    }
    for (const key of Array.from(this.dirs)) {
      if (key !== from && !key.startsWith(`${from}/`)) continue;
      this.dirs.delete(key);
      this.dirs.add(`${to}${key.slice(from.length)}`);
    }
  }
}

function guest(fake: FakeGuest): GuestIO {
  return fake as unknown as GuestIO;
}

async function installed(): Promise<FakeGuest> {
  const fake = new FakeGuest();
  await STEPS.install(guest(fake));
  return fake;
}

describe("VFS bench workloads", () => {
  test("install writes both Wasm bindings at their full size", async () => {
    const fake = await installed();
    const wasmWrites = fake.calls.filter(([op, path]) => op === "write" && path.endsWith(".wasm"));
    expect(wasmWrites.map(([, , size]) => size).toSorted((a, b) => a! - b!)).toEqual([
      12_080_428, 12_080_428, 15_844_785, 15_844_785,
    ]);
  });

  test("vite counts only ENOENT as a resolver miss", async () => {
    const ok = await installed();
    await STEPS.vite(guest(ok));

    const ioError = await installed();
    ioError.missingErrno = 29;
    await expect(STEPS.vite(guest(ioError))).rejects.toThrow("errno 29");

    const hit = await installed();
    const module = hit.calls.find(
      ([op, path]) =>
        op === "write" && path.startsWith("/work/app/node_modules/") && path.endsWith(".js"),
    )![1];
    hit.phantoms.add(module.replace(/\.js$/, ".ts"));
    await expect(STEPS.vite(guest(hit))).rejects.toThrow("expected ENOENT");
  });

  test("save-setup creates the directory save writes under on an empty volume", async () => {
    const fake = new FakeGuest();
    await STEPS["save-setup"](guest(fake));
    await STEPS.save(guest(fake));
    expect(fake.dirs.has("/work")).toBe(true);
    expect(fake.files.has("/work/doc/main.ts")).toBe(true);
  });

  test("each save ends only after its rename is made durable", async () => {
    const fake = new FakeGuest();
    fake.dirs.add("/work");
    const result = await STEPS.save(guest(fake));
    const ops = fake.calls.map(([op, path]) => `${op} ${path}`);
    const renames = ops.flatMap((op, index) => (op.startsWith("rename") ? [index] : []));
    expect(renames).toHaveLength(40);
    for (const index of renames) expect(ops[index + 1]).toBe("syncDirectory /work/doc");
    expect(result.samples).toHaveLength(40);
    expect(Object.keys(result.phases ?? {})).toEqual(["write", "fsync", "rename", "dirsync"]);
  });
});

describe("VFS bench pairing guard", () => {
  const record = (
    arm: "base" | "head",
    bytes: number,
    calls = 10,
    sequence: Sequence = "isolated",
    ms = 1,
  ): RunRecord => ({
    sequence,
    arm,
    browser: "chromium",
    backend: "indexeddb",
    run: 0,
    workload: "vite",
    ms,
    settleMs: 0,
    calls,
    bytes,
  });

  test("accepts identical calls and bytes", () => {
    expect(() => assertSameWork([record("base", 4096), record("head", 4096)])).not.toThrow();
  });

  test("rejects equal call counts that moved different bytes", () => {
    expect(() => assertSameWork([record("base", 16_384), record("head", 12_288)])).toThrow(
      "moved 12288 B",
    );
  });

  test("rejects different call counts", () => {
    expect(() => assertSameWork([record("base", 1, 10), record("head", 1, 11)])).toThrow(
      "11 calls",
    );
  });

  test("compares work only within one sequence", () => {
    const records = [record("base", 4096), record("head", 4096)];
    const mixed = [record("base", 8192, 12, "mixed"), record("head", 8192, 12, "mixed")];
    expect(() => assertSameWork(records.concat(mixed))).not.toThrow();
    const skewed = [record("base", 8192, 12, "mixed"), record("head", 4096, 12, "mixed")];
    expect(() => assertSameWork(records.concat(skewed))).toThrow("mixed/chromium/indexeddb/vite");
  });

  test("keeps isolated and mixed cells apart", () => {
    const cells = summarize([
      record("base", 1, 10, "isolated", 10),
      record("head", 1, 10, "isolated", 9),
      record("base", 1, 10, "mixed", 10),
      record("head", 1, 10, "mixed", 12),
    ]);
    expect(cells.map((cell) => [cell.sequence, cell.ratio])).toEqual([
      ["isolated", 0.9],
      ["mixed", 1.2],
    ]);
  });
});
