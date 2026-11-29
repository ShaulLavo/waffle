import { expect, spyOn, test } from "bun:test";
import { MemoryBackend } from "../fs";
import { MemFS } from "../fs/memory";
import { FilesystemError } from "../fs/protocol";
import { storeIdentity, parseFileIdentity } from "../fs/storage/file-identity";
import {
  exportWorkspaceArchive,
  WorkspaceExportError,
  WORKSPACE_EXPORT_LIMITS,
} from "../fs/workspace/workspace-export";
import {
  parseWorkspaceArchive,
  type ArchiveEvent,
  type ArchiveOptions,
} from "../fs/workspace/workspace-archive";
import type {
  ByteRange,
  ReadOutcome,
  ReadValue,
  SnapshotPage,
  VersionLease,
  VersionStat,
  WorkspaceVfs,
} from "../fs/workspace/workspace-types";
import { publicReadFixture, heldNativeReadFixture } from "./fixtures/workspace-read";
import { RangeFixture } from "./fixtures/opfs-range-storage";

const encoder = new TextEncoder();
function fixture(paths: readonly string[] = ["/file"], size = 3) {
  const seed = new MemFS();
  for (const path of paths) seed.writeFile(path, new Uint8Array(size).fill(65));
  return publicReadFixture(new MemoryBackend(seed));
}
type Fixture = ReturnType<typeof fixture>;
interface Hooks {
  page?(page: SnapshotPage, scan: number, pull: number): Promise<SnapshotPage>;
  beforePin?(): Promise<void>;
  pinStat?(stat: VersionStat): VersionStat;
  read?(value: ReadOutcome<ReadValue>, range?: ByteRange): Promise<ReadOutcome<ReadValue>>;
  cursorClose?(): Promise<void>;
  leaseClose?(): Promise<void>;
}
function observe(workspace: WorkspaceVfs, hooks: Hooks = {}) {
  const counts = { scans: 0, pulls: 0, pins: 0, reads: 0, largestRange: 0, closed: 0 };
  const wrapped: WorkspaceVfs = {
    ...workspace,
    snapshot(options, signal) {
      const scan = ++counts.scans;
      const cursor = workspace.snapshot(options, signal);
      return {
        async next() {
          const page = await cursor.next();
          const pull = ++counts.pulls;
          return hooks.page ? hooks.page(page, scan, pull) : page;
        },
        async close() {
          await cursor.close();
          await hooks.cursorClose?.();
        },
      };
    },
    async pin(target, version, signal) {
      counts.pins++;
      await hooks.beforePin?.();
      const result = await workspace.pin(target, version, signal);
      if (result.kind !== "ok") return result;
      const original = result.value;
      const lease: VersionLease = {
        stat: hooks.pinStat ? hooks.pinStat(original.stat) : original.stat,
        async read(range, readSignal) {
          counts.reads++;
          counts.largestRange = Math.max(counts.largestRange, range?.length ?? Infinity);
          const value = await original.read(range, readSignal);
          return hooks.read ? hooks.read(value, range) : value;
        },
        async close() {
          counts.closed++;
          await original.close();
          await hooks.leaseClose?.();
        },
      };
      return { kind: "ok", value: lease };
    },
  };
  return { workspace: wrapped, counts };
}
async function capture<T>(work: Promise<T>) {
  return work.then(
    (value) => ({ kind: "ok", value }) as const,
    (error: unknown) => ({ kind: "error", error }) as const,
  );
}
async function consume(workspace: WorkspaceVfs, options?: ArchiveOptions) {
  const events: ArchiveEvent[] = [];
  for await (const event of parseWorkspaceArchive(exportWorkspaceArchive(workspace, options)))
    events.push(event);
  return events;
}
async function rejected(workspace: WorkspaceVfs, options?: ArchiveOptions): Promise<unknown> {
  const result = await capture(consume(workspace, options));
  if (result.kind === "ok") throw new Error("Expected export failure");
  return result.error;
}
function refusal(error: unknown): WorkspaceExportError["refusal"] {
  if (!(error instanceof WorkspaceExportError)) throw error;
  return error.refusal;
}
function released(value: Fixture): void {
  const resources = value.service.resources();
  expect(resources.workspaceCursors).toBe(0);
  expect(resources.readerLeases ?? 0).toBe(0);
  expect(resources.readerTickets ?? 0).toBe(0);
  expect(resources.readerOperations ?? 0).toBe(0);
  expect(resources.readerPinBytes ?? 0).toBe(0);
  expect(resources.readerResultBytes ?? 0).toBe(0);
}

function expectFileEntry(
  entry: Extract<ArchiveEvent, { kind: "entry" }>["entry"],
  selected: VersionStat,
  size: number,
): void {
  if (entry.path !== "/file") return;
  expect(entry).toEqual({
    path: "/file",
    kind: "file",
    size,
    mode: selected.mode,
    mtime: selected.mtime,
    sourceIdentity: storeIdentity(selected, selected.cut.workspace),
  });
}

for (const size of [0, 1, 65535, 65536, 65537, 3 * 65536 + 7]) {
  test(`real service exports exact metadata and bounded file bytes for ${size}`, async () => {
    const value = fixture(["/file"], size);
    const observed = observe(value.workspace);
    try {
      const selected = await value.workspace.stat("/file");
      if (selected.kind !== "ok") throw new Error(selected.kind);
      let count = 0;
      const paths: string[] = [];
      let complete = false;
      for await (const event of parseWorkspaceArchive(exportWorkspaceArchive(observed.workspace))) {
        if (event.kind === "entry") {
          paths.push(event.entry.path);
          expectFileEntry(event.entry, selected.value, size);
        }
        if (event.kind === "data") {
          expect(event.bytes.length).toBeLessThanOrEqual(65536);
          expect(event.bytes.every((byte) => byte === 65)).toBe(true);
          count += event.bytes.length;
        }
        if (event.kind === "complete") complete = true;
      }
      expect(paths).toEqual(["/", "/file"]);
      expect(count).toBe(size);
      expect(complete).toBe(true);
      expect(observed.counts.pins).toBe(1);
      expect(observed.counts.closed).toBe(1);
      expect(observed.counts.largestRange).toBeLessThanOrEqual(WORKSPACE_EXPORT_LIMITS.chunkBytes);
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("canonical component order spans unsorted multi-page public snapshots without sorting a corpus", async () => {
  const paths = ["/z", "/a-/file", "/a/z", "/a/a", "/a.a", "/😀/z", "/é/x"];
  for (let index = 135; index >= 0; index--) paths.push(`/wide/${String(index).padStart(3, "0")}`);
  const value = fixture(paths, 0);
  const observed = observe(value.workspace);
  try {
    const events = await consume(observed.workspace);
    const ordered = events.flatMap((event) => (event.kind === "entry" ? [event.entry.path] : []));
    const wide = Array.from(
      { length: 136 },
      (_, index) => `/wide/${String(index).padStart(3, "0")}`,
    );
    expect(ordered).toEqual(
      ["/", "/a", "/a/a", "/a/z", "/a-", "/a-/file", "/a.a", "/wide"].concat(wide, [
        "/z",
        "/é",
        "/é/x",
        "/😀",
        "/😀/z",
      ]),
    );
    expect(observed.counts.scans).toBe(
      Math.ceil(ordered.length / WORKSPACE_EXPORT_LIMITS.windowEntries) + 1,
    );
    expect(observed.counts.pulls).toBeGreaterThan(observed.counts.scans * 2);
    released(value);
  } finally {
    await value.close();
  }
});

for (const phase of [
  "scan",
  "between-scans",
  "before-pin",
  "pinned-read",
  "final-pull",
  "final-scan",
] as const) {
  for (const mutation of ["write", "rename", "replace"] as const) {
    test(`real ${mutation} at ${phase} never completes a mixed archive`, async () => {
      const value = fixture(["/file"], 65537);
      let changed = false;
      const mutate = async () => {
        if (changed) return;
        changed = true;
        if (mutation === "rename") return value.client.asyncCall("move", ["/file", "/renamed"]);
        if (mutation === "replace") await value.client.asyncCall("remove", ["/file"]);
        await value.client.asyncCall("writeFile", ["/file"], encoder.encode("new"));
      };
      const observed = observe(value.workspace, {
        async page(page, scan) {
          if (phase === "scan" && scan === 1 && page.kind === "entries") await mutate();
          if (phase === "between-scans" && scan === 1 && page.kind === "complete") await mutate();
          if (phase === "final-scan" && scan === 2 && page.kind === "complete") await mutate();
          if (phase === "final-pull" && scan === 2 && page.kind === "entries") await mutate();
          return page;
        },
        async beforePin() {
          if (phase === "before-pin") await mutate();
        },
        async read(result) {
          if (phase === "pinned-read") await mutate();
          return result;
        },
      });
      try {
        if (phase === "final-scan") {
          // A mutation after the final completed cut is later than the exported source cut.
          const events = await consume(observed.workspace);
          expect(events.at(-1)?.kind).toBe("complete");
          const bytes = events.flatMap((event) => (event.kind === "data" ? [event.bytes] : []));
          expect(bytes.reduce((sum, part) => sum + part.length, 0)).toBe(65537);
          expect(bytes.every((part) => part.every((byte) => byte === 65))).toBe(true);
        } else {
          const failure = refusal(await rejected(observed.workspace));
          expect(["restart", "resnapshot", "version-gone"]).toContain(failure.kind);
        }
        expect(changed).toBe(true);
        released(value);
      } finally {
        await value.close();
      }
    });
  }
}

test("real lease reads retain untouched old bytes after a write, then final validation refuses the changed cut", async () => {
  const value = fixture(["/file"], 3 * 65536 + 1);
  const seen: number[] = [];
  const observed = observe(value.workspace, {
    async read(result) {
      if (result.kind === "ok") seen.push(result.value.bytes[0]!);
      if (seen.length === 1)
        await value.client.asyncCall("writeFile", ["/file"], new Uint8Array([90]));
      return result;
    },
  });
  try {
    expect(refusal(await rejected(observed.workspace)).kind).toBe("resnapshot");
    expect(seen).toEqual([65, 65, 65, 65]);
    released(value);
  } finally {
    await value.close();
  }
});

test("cursor and lease pressure are real public refusals and do not close caller-owned resources", async () => {
  const value = fixture();
  const cursors = [value.workspace.snapshot(), value.workspace.snapshot()];
  const leases: VersionLease[] = [];
  try {
    expect(refusal(await rejected(value.workspace))).toEqual({
      kind: "pressure",
      resource: "cursor",
    });
    for (const cursor of cursors) await cursor.close();
    for (let index = 0; index < 16; index++) {
      const result = await value.workspace.pin("/file");
      if (result.kind !== "ok") throw new Error(result.kind);
      leases.push(result.value);
    }
    expect(refusal(await rejected(value.workspace))).toEqual({
      kind: "pressure",
      resource: "leases",
    });
    expect(value.service.resources().readerLeases).toBe(16);
    for (const lease of leases) await lease.close();
    released(value);
    expect((await consume(value.workspace)).at(-1)?.kind).toBe("complete");
  } finally {
    await Promise.all(cursors.map((cursor) => cursor.close()));
    await Promise.all(leases.map((lease) => lease.close()));
    await value.close();
  }
});

for (const primary of [undefined, null, false, 0, ""]) {
  for (const resource of ["cursor", "lease"] as const) {
    test(`${resource} retains exact falsy primary ${String(primary)} plus cleanup identity`, async () => {
      const value = fixture();
      const cleanup = new Error("cleanup");
      const observed = observe(value.workspace, {
        async page(page) {
          if (resource === "cursor") throw primary;
          return page;
        },
        async read(result) {
          if (resource === "lease") throw primary;
          return result;
        },
        async cursorClose() {
          if (resource === "cursor") throw cleanup;
        },
        async leaseClose() {
          if (resource === "lease") throw cleanup;
        },
      });
      try {
        const error = await rejected(observed.workspace);
        if (!(error instanceof AggregateError)) throw error;
        expect(error.errors[0]).toBe(primary);
        expect(error.errors[1]).toBe(cleanup);
        released(value);
      } finally {
        await value.close();
      }
    });
  }
}

for (const cleanup of [undefined, null, false, 0, ""]) {
  test(`normal lease closure preserves falsy cleanup ${String(cleanup)}`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async leaseClose() {
        throw cleanup;
      },
    });
    try {
      expect(await rejected(observed.workspace)).toBe(cleanup);
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("pre-aborted export opens no resource and preserves the exact reason", async () => {
  const value = fixture();
  const controller = new AbortController();
  controller.abort(false);
  const observed = observe(value.workspace);
  try {
    expect(await rejected(observed.workspace, { signal: controller.signal })).toBe(false);
    expect(observed.counts.scans).toBe(0);
    expect(observed.counts.pins).toBe(0);
    released(value);
  } finally {
    await value.close();
  }
});

test("held native read cancellation joins original I/O and lease closure before rejecting", async () => {
  const physical = new RangeFixture();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let value: Awaited<ReturnType<typeof heldNativeReadFixture>> | undefined;
  let work: ReturnType<typeof capture> | undefined;
  try {
    value = await heldNativeReadFixture(physical, gate.promise, () => entered.resolve());
    const controller = new AbortController();
    let settled = false;
    work = capture(consume(value.value.workspace, { signal: controller.signal }));
    void work.then(() => {
      settled = true;
    });
    await entered.promise;
    controller.abort(0);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(value.storage.resources().opfsReaderWork).toBe(1);
    expect(value.value.service.resources().readerLeases).toBe(1);
    gate.resolve();
    const result = await work;
    expect(result).toEqual({ kind: "error", error: 0 });
    expect(value.storage.resources().opfsReaderWork).toBe(0);
    released(value.value);
  } finally {
    gate.resolve();
    await work;
    await value?.value.close();
    await physical.cleanup();
  }
});

for (const resource of ["cursor", "lease"] as const) {
  test(`abort during ${resource} delivery closes but joins the started rejecting pull`, async () => {
    const value = fixture();
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let closes = 0;
    const closed = Promise.withResolvers<void>();
    const hold = async () => {
      controller.abort(false);
      entered.resolve();
      await gate.promise;
      throw 0;
    };
    const observed = observe(value.workspace, {
      async page(page) {
        if (resource === "cursor") return hold();
        return page;
      },
      async read(result) {
        if (resource === "lease") return hold();
        return result;
      },
      async cursorClose() {
        if (resource === "cursor") {
          closes++;
          closed.resolve();
        }
      },
      async leaseClose() {
        if (resource === "lease") {
          closes++;
          closed.resolve();
        }
      },
    });
    let work: ReturnType<typeof capture> | undefined;
    try {
      work = capture(consume(observed.workspace, { signal: controller.signal }));
      await entered.promise;
      let done = false;
      void work.then(() => {
        done = true;
      });
      // A stream owns the wrapped read too, not only the underlying service ticket.
      // Cursor close still starts immediately; lease close joins the accepted read first.
      if (resource === "cursor") await closed.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(done).toBe(false);
      if (resource === "lease") {
        expect(closes).toBe(0);
        expect(value.service.resources().readerLeases).toBe(1);
      }
      gate.resolve();
      await closed.promise;
      expect(await work).toEqual({ kind: "error", error: false });
      expect(closes).toBe(1);
      released(value);
    } finally {
      gate.resolve();
      await work;
      await value.close();
    }
  });
}

test("early consumer return closes the pinned lease even before payload pulls", async () => {
  const value = fixture();
  const observed = observe(value.workspace);
  const stream = exportWorkspaceArchive(observed.workspace);
  try {
    while (observed.counts.pins === 0) expect((await stream.next()).done).toBe(false);
    expect(value.service.resources().readerLeases).toBe(1);
    await stream.return(undefined);
    expect(observed.counts.reads).toBe(0);
    expect(observed.counts.closed).toBe(1);
    released(value);
  } finally {
    await stream.return(undefined);
    await value.close();
  }
});

for (const mismatch of ["version", "cut", "range", "size", "backing"] as const) {
  test(`deliberately broken lease ${mismatch} cannot finish a valid archive`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async read(result) {
        if (result.kind !== "ok") return result;
        const read = result.value;
        if (mismatch === "version")
          return {
            kind: "ok",
            value: {
              ...read,
              stat: {
                ...read.stat,
                ...parseFileIdentity({
                  id: read.stat.id.toString(16),
                  version: (read.stat.version + 1n).toString(16),
                }),
              },
            },
          };
        if (mismatch === "cut")
          return {
            kind: "ok",
            value: {
              ...read,
              stat: { ...read.stat, cut: { ...read.stat.cut, workspace: crypto.randomUUID() } },
            },
          };
        if (mismatch === "range")
          return {
            kind: "ok",
            value: { ...read, range: { offset: 1, length: read.range.length } },
          };
        if (mismatch === "size")
          return { kind: "ok", value: { ...read, bytes: read.bytes.subarray(1) } };
        return { kind: "ok", value: { ...read, bytes: new Uint8Array(1024).subarray(1, 4) } };
      },
    });
    try {
      expect(["contract", "resnapshot"]).toContain(
        refusal(await rejected(observed.workspace)).kind,
      );
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("archive budget refusal releases the actual lease", async () => {
  const value = fixture();
  try {
    const error = await rejected(value.workspace, {
      budget: { maxEntries: 1, maxFileBytes: 3, maxTotalBytes: 3 },
    });
    expect(error).toMatchObject({ code: "LIMIT" });
    released(value);
  } finally {
    await value.close();
  }
});

for (const cleanup of [undefined, null, false, 0, ""]) {
  test(`normal cursor closure preserves falsy cleanup ${String(cleanup)}`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async cursorClose() {
        throw cleanup;
      },
    });
    try {
      expect(await rejected(observed.workspace)).toBe(cleanup);
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("empty workspace is a complete root-only archive", async () => {
  const value = fixture([]);
  try {
    const events = await consume(value.workspace);
    expect(events.flatMap((event) => (event.kind === "entry" ? [event.entry.path] : []))).toEqual([
      "/",
    ]);
    expect(events.at(-1)).toEqual({
      kind: "complete",
      summary: { entries: 1, fileBytes: 0, linkTargetBytes: 0 },
    });
    released(value);
  } finally {
    await value.close();
  }
});

test("large real memory file streams through one bounded lease with consumer backpressure", async () => {
  const value = fixture(["/file"], 8 * 1024 * 1024 + 1);
  const observed = observe(value.workspace);
  const source = exportWorkspaceArchive(observed.workspace);
  try {
    let bytes = 0;
    for await (const event of parseWorkspaceArchive(source)) {
      if (event.kind !== "data") continue;
      bytes += event.bytes.length;
      const reads = observed.counts.reads;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observed.counts.reads).toBe(reads);
      expect(value.service.resources().readerLeases).toBe(1);
    }
    expect(bytes).toBe(8 * 1024 * 1024 + 1);
    expect(observed.counts.reads).toBe(129);
    expect(observed.counts.largestRange).toBe(65536);
    released(value);
  } finally {
    await source.return(undefined);
    await value.close();
  }
});

test("denied file data is a real permission refusal, not an empty successful entry", async () => {
  const value = fixture();
  try {
    const root = await value.client.asyncCall("preopen", ["/"]);
    const handle = (await value.client.asyncCall("resolve", [root, "file"])).node;
    value.client.retain(handle);
    value.backend.shared.mutate(undefined, undefined, () =>
      value.backend.shared.setMode(handle, 0),
    );
    expect(refusal(await rejected(value.workspace))).toEqual({ kind: "denied" });
    released(value);
  } finally {
    await value.close();
  }
});

for (const dimension of ["workspace", "history", "generation", "sequence"] as const) {
  test(`same-looking completed snapshot with foreign ${dimension} requires resnapshot`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async page(page, scan) {
        if (page.kind !== "complete" || scan !== 2) return page;
        const cut = page.cut;
        if (dimension === "workspace")
          return { kind: "complete", cut: { ...cut, workspace: crypto.randomUUID() } };
        if (dimension === "history")
          return {
            kind: "complete",
            cut: { ...cut, watermark: { ...cut.watermark, history: crypto.randomUUID() } },
          };
        // These are actual branded cuts selected after an actual mutation, not fabricated numeric brands.
        await value.client.asyncCall("writeFile", ["/new"], new Uint8Array());
        const newer = await value.workspace.stat("/");
        if (newer.kind !== "ok") throw new Error(newer.kind);
        if (dimension === "generation")
          return { kind: "complete", cut: { ...cut, generation: newer.value.cut.generation } };
        return {
          kind: "complete",
          cut: { ...cut, watermark: { ...cut.watermark, seq: newer.value.cut.watermark.seq } },
        };
      },
    });
    try {
      expect(refusal(await rejected(observed.workspace)).kind).toBe("resnapshot");
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("endless empty snapshot pages hit a fixed scan budget and close the cursor", async () => {
  const value = fixture();
  const observed = observe(value.workspace, {
    async page() {
      return { kind: "entries", entries: [] };
    },
  });
  try {
    expect(refusal(await rejected(observed.workspace))).toEqual({ kind: "scan-limit" });
    expect(observed.counts.pulls).toBe(WORKSPACE_EXPORT_LIMITS.scanPages);
    released(value);
  } finally {
    await value.close();
  }
});

test("synchronous abort inside cursor.next observes its started rejection and calls close once", async () => {
  const value = fixture();
  const controller = new AbortController();
  let closes = 0;
  const workspace: WorkspaceVfs = {
    ...value.workspace,
    snapshot(options, signal) {
      const cursor = value.workspace.snapshot(options, signal);
      return {
        next() {
          const work = cursor.next().then(() => {
            throw 0;
          });
          controller.abort(false);
          return work;
        },
        async close() {
          closes++;
          await cursor.close();
        },
      };
    },
  };
  try {
    expect(await rejected(workspace, { signal: controller.signal })).toBe(false);
    expect(closes).toBe(1);
    released(value);
  } finally {
    await value.close();
  }
});

test("consumer return awaits failing lease cleanup and keeps its exact falsy value", async () => {
  const value = fixture();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const observed = observe(value.workspace, {
    async leaseClose() {
      entered.resolve();
      await gate.promise;
      throw false;
    },
  });
  const source = exportWorkspaceArchive(observed.workspace);
  let closing: ReturnType<typeof capture> | undefined;
  try {
    while (!observed.counts.pins) await source.next();
    closing = capture(source.return(undefined));
    await entered.promise;
    let done = false;
    void closing.then(() => {
      done = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    gate.resolve();
    expect(await closing).toEqual({ kind: "error", error: false });
    released(value);
  } finally {
    gate.resolve();
    await closing;
    await source.return(undefined);
    await value.close();
  }
});

for (const delivery of ["lease", "rejection"] as const) {
  test(`abort joins a held pin ${delivery} and closes a late real lease`, async () => {
    const value = fixture();
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let acquired: VersionLease | undefined;
    const workspace: WorkspaceVfs = {
      ...value.workspace,
      async pin(target, version, signal) {
        const result = await value.workspace.pin(target, version, signal);
        if (result.kind === "ok") acquired = result.value;
        entered.resolve();
        await gate.promise;
        if (delivery === "lease") return result;
        await acquired?.close();
        throw 0;
      },
    };
    let work: ReturnType<typeof capture> | undefined;
    try {
      work = capture(consume(workspace, { signal: controller.signal }));
      await entered.promise;
      controller.abort(false);
      let settled = false;
      void work.then(() => {
        settled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      gate.resolve();
      expect(await work).toEqual({ kind: "error", error: false });
      released(value);
    } finally {
      gate.resolve();
      await work;
      await acquired?.close();
      await value.close();
    }
  });
}

function changedStat(stat: VersionStat, field: string): VersionStat {
  if (field === "id" || field === "version")
    return {
      ...stat,
      ...parseFileIdentity({
        id: (stat.id - (field === "id" ? 1n : 0n)).toString(16),
        version: (stat.version + (field === "version" ? 1n : 0n)).toString(16),
      }),
    };
  if (field === "cut") return { ...stat, cut: { ...stat.cut, workspace: crypto.randomUUID() } };
  if (field === "kind") {
    const { id, version, cut, size, mtime, mode } = stat;
    return { id, version, cut, size, mtime, mode, kind: "directory" };
  }
  if (field === "size") return { ...stat, size: stat.size + 1 };
  if (field === "mtime") return { ...stat, mtime: stat.mtime + 1 };
  if (field === "mode") return { ...stat, mode: stat.mode ^ 1 };
  throw new Error(`Unknown stat field ${field}`);
}

for (const size of [0, 3]) {
  for (const field of ["id", "version", "kind", "size", "mtime", "mode", "cut"]) {
    test(`acquired lease ${field} mismatch refuses before reads for ${size} bytes`, async () => {
      const value = fixture(["/file"], size);
      const observed = observe(value.workspace, { pinStat: (stat) => changedStat(stat, field) });
      try {
        expect(refusal(await rejected(observed.workspace)).kind).toBe(
          field === "cut" ? "resnapshot" : "contract",
        );
        expect(observed.counts.pins).toBe(1);
        expect(observed.counts.reads).toBe(0);
        expect(observed.counts.closed).toBe(1);
        released(value);
      } finally {
        await value.close();
      }
    });
  }
}

for (const field of ["kind", "size", "mtime", "mode"]) {
  test(`read stat ${field} mismatch cannot complete an archive`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async read(result) {
        if (result.kind !== "ok") return result;
        return {
          kind: "ok",
          value: { ...result.value, stat: changedStat(result.value.stat, field) },
        };
      },
    });
    try {
      expect(refusal(await rejected(observed.workspace)).kind).toBe("contract");
      expect(observed.counts.reads).toBe(1);
      released(value);
    } finally {
      await value.close();
    }
  });
}

function deliveredWorkspace(
  workspace: WorkspaceVfs,
  delivery: "page" | "read",
  delivered: <T extends object & { kind: string }>(original: T) => T,
): WorkspaceVfs {
  return {
    ...workspace,
    snapshot(options, signal) {
      const cursor = workspace.snapshot(options, signal);
      return {
        next: () => cursor.next().then((page) => (delivery === "page" ? delivered(page) : page)),
        close: () => cursor.close(),
      };
    },
    async pin(target, version, signal) {
      const result = await workspace.pin(target, version, signal);
      if (result.kind !== "ok") return result;
      const lease = result.value;
      return {
        kind: "ok",
        value: {
          stat: lease.stat,
          read: (range, readSignal) =>
            lease
              .read(range, readSignal)
              .then((read) => (delivery === "read" ? delivered(read) : read)),
          close: () => lease.close(),
        },
      };
    },
  };
}

for (const delivery of ["page", "read"] as const) {
  test(`fulfilled ${delivery} observes then once and preserves delivered accessors`, async () => {
    const value = fixture();
    let thenReads = 0;
    let kindReads = 0;
    const sentinel = new Error("second observation");
    function delivered<T extends object & { kind: string }>(original: T): T {
      if (thenReads) return original;
      return Object.defineProperties(
        { ...original },
        {
          // oxlint-disable-next-line unicorn/no-thenable -- Detect repeated promise assimilation.
          then: {
            get() {
              if (++thenReads > 1) throw sentinel;
              return undefined;
            },
          },
          kind: {
            get() {
              kindReads++;
              return original.kind;
            },
          },
        },
      );
    }
    const workspace = deliveredWorkspace(value.workspace, delivery, delivered);
    try {
      expect((await consume(workspace)).at(-1)?.kind).toBe("complete");
      expect(thenReads).toBe(1);
      expect(kindReads).toBeGreaterThan(0);
      released(value);
    } finally {
      await value.close();
    }
  });
}

for (const delivery of ["page", "read"] as const) {
  for (const reason of [undefined, null, false, 0, ""]) {
    test(`${delivery} then getter rejection retains exact falsy ${String(reason)}`, async () => {
      const value = fixture();
      let reads = 0;
      const workspace = deliveredWorkspace(value.workspace, delivery, (original) =>
        // oxlint-disable-next-line unicorn/no-thenable -- Exercise exact getter rejection reasons.
        Object.defineProperty(original, "then", {
          get() {
            reads++;
            throw reason;
          },
        }),
      );
      try {
        expect(await rejected(workspace)).toBe(reason);
        expect(reads).toBe(1);
        released(value);
      } finally {
        await value.close();
      }
    });
  }
}

for (const path of ["/a\\b", "/a\udc80b", "/a\udcffb"]) {
  test(`valid workspace path ${JSON.stringify(path)} round-trips through v3 archive export`, async () => {
    const value = fixture([path]);
    try {
      expect((await value.workspace.stat(path)).kind).toBe("ok");
      const events = await consume(value.workspace);
      expect(events.flatMap((event) => (event.kind === "entry" ? [event.entry.path] : []))).toEqual(
        ["/", path],
      );
      expect(events.at(-1)?.kind).toBe("complete");
      released(value);
    } finally {
      await value.close();
    }
  });
}

for (const backing of ["shared", "resizable"] as const) {
  test(`broken ${backing} range backing is refused without retaining the real lease`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async read(result) {
        if (result.kind !== "ok") return result;
        const length = result.value.bytes.length;
        const buffer =
          backing === "shared"
            ? new SharedArrayBuffer(length)
            : new ArrayBuffer(length, { maxByteLength: length * 2 });
        return {
          kind: "ok",
          value: Object.defineProperty({ ...result.value }, "bytes", {
            value: new Uint8Array(buffer),
          }),
        };
      },
    });
    try {
      expect(refusal(await rejected(observed.workspace)).kind).toBe("contract");
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("directory traversal denial maps to the same explicit denial as file reads", async () => {
  const value = fixture(["/directory/file"]);
  try {
    const root = await value.client.asyncCall("preopen", ["/"]);
    const handle = (await value.client.asyncCall("resolve", [root, "directory"])).node;
    value.client.retain(handle);
    value.backend.shared.mutate(undefined, undefined, () =>
      value.backend.shared.setMode(handle, 0),
    );
    expect(refusal(await rejected(value.workspace))).toEqual({ kind: "denied" });
    released(value);
  } finally {
    await value.close();
  }
});

for (const kind of ["count", "metadata"] as const) {
  test(`bounded successor windows preserve every path across ${kind} limits`, async () => {
    const prefix = kind === "metadata" ? "p".repeat(3500) : "p";
    const count = kind === "metadata" ? 24 : 384;
    const paths = Array.from(
      { length: count },
      (_, index) => `/${prefix}${String(index).padStart(4, "0")}`,
    );
    const value = fixture(paths.toReversed(), 0);
    const observed = observe(value.workspace);
    try {
      const events = await consume(observed.workspace);
      expect(events.flatMap((event) => (event.kind === "entry" ? [event.entry.path] : []))).toEqual(
        ["/"].concat(paths),
      );
      expect(events.at(-1)?.kind).toBe("complete");
      expect(observed.counts.scans).toBeLessThan(count / 2);
      expect(observed.counts.scans).toBeGreaterThan(2);
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("metadata-window trimming never skips an earlier excluded path when space reopens", async () => {
  const paths = Array.from(
    { length: 100 },
    (_, index) => `/k${String(index).padStart(3, "0")}${index % 2 ? "" : "x".repeat(3900)}`,
  );
  const unsorted = paths
    .filter((_, index) => index % 2 === 0)
    .concat(paths.filter((_, index) => index % 2 !== 0));
  const value = fixture(unsorted, 0);
  try {
    const events = await consume(value.workspace);
    expect(events.flatMap((event) => (event.kind === "entry" ? [event.entry.path] : []))).toEqual(
      ["/"].concat(paths),
    );
    expect(events.at(-1)?.kind).toBe("complete");
    released(value);
  } finally {
    await value.close();
  }
});

for (const path of ["relative", "/a//b", "/a/./b", "/a/../b", "/a\0b"]) {
  test(`malformed provider path ${JSON.stringify(path)} remains a contract refusal`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async page(page) {
        if (page.kind !== "entries") return page;
        return { kind: "entries", entries: page.entries.map((entry) => ({ ...entry, path })) };
      },
    });
    try {
      expect(refusal(await rejected(observed.workspace)).kind).toBe("contract");
      released(value);
    } finally {
      await value.close();
    }
  });
}

for (const limit of ["count", "bytes"] as const) {
  test(`broken public snapshot page ${limit} bound refuses and releases the cursor`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      async page(page) {
        if (page.kind !== "entries") return page;
        const entry = page.entries[0]!;
        const entries =
          limit === "count"
            ? Array.from({ length: 129 }, () => entry)
            : Array.from({ length: 25 }, (_, index) => ({
                ...entry,
                path: `/${String(index).padStart(2, "0")}${"x".repeat(3998)}`,
              }));
        return { kind: "entries", entries };
      },
    });
    try {
      expect(refusal(await rejected(observed.workspace))).toEqual({
        kind: "contract",
        detail: limit === "count" ? "Snapshot page count exceeded" : "Snapshot page bytes exceeded",
      });
      released(value);
    } finally {
      await value.close();
    }
  });
}

for (const delivery of ["page", "read"] as const) {
  test(`abort before fulfilled ${delivery} observation preserves reason without reading late accessors`, async () => {
    const value = fixture();
    const controller = new AbortController();
    let getters = 0;
    const workspace = deliveredWorkspace(value.workspace, delivery, (original) => {
      controller.abort(false);
      return Object.defineProperty({ ...original }, "kind", {
        get() {
          getters++;
          throw new Error("late accessor");
        },
      });
    });
    try {
      expect(await rejected(workspace, { signal: controller.signal })).toBe(false);
      expect(getters).toBe(0);
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("a permission-shaped abort reason is not remapped as directory denial", async () => {
  const value = fixture();
  const controller = new AbortController();
  const reason = new FilesystemError(2);
  const workspace = deliveredWorkspace(value.workspace, "page", (original) => {
    controller.abort(reason);
    return original;
  });
  try {
    expect(await rejected(workspace, { signal: controller.signal })).toBe(reason);
    released(value);
  } finally {
    await value.close();
  }
});

test("a pin refusal delivered after abort cannot replace the exact cancellation reason", async () => {
  const value = fixture();
  const controller = new AbortController();
  const workspace: WorkspaceVfs = {
    ...value.workspace,
    async pin(target, version, signal) {
      const result = await value.workspace.pin(target, version, signal);
      if (result.kind === "ok") await result.value.close();
      controller.abort(false);
      return { kind: "denied" };
    },
  };
  try {
    expect(await rejected(workspace, { signal: controller.signal })).toBe(false);
    released(value);
  } finally {
    await value.close();
  }
});

test("a range subclass is a provider contract violation, not archive byte ownership", async () => {
  const value = fixture();
  class BorrowedBytes extends Uint8Array {}
  const observed = observe(value.workspace, {
    async read(result) {
      if (result.kind !== "ok") return result;
      return {
        kind: "ok",
        value: { ...result.value, bytes: new BorrowedBytes(result.value.bytes) },
      };
    },
  });
  try {
    expect(refusal(await rejected(observed.workspace))).toEqual({
      kind: "contract",
      detail: "Lease returned an invalid bounded range",
    });
    released(value);
  } finally {
    await value.close();
  }
});

test("a completed provider snapshot missing its root is a contract refusal before encoding", async () => {
  const value = fixture();
  const observed = observe(value.workspace, {
    async page(page) {
      if (page.kind !== "entries") return page;
      return { kind: "entries", entries: page.entries.filter((entry) => entry.path !== "/") };
    },
  });
  try {
    expect(refusal(await rejected(observed.workspace))).toEqual({
      kind: "contract",
      detail: "Completed snapshot has no root directory",
    });
    released(value);
  } finally {
    await value.close();
  }
});

function unsupportedEntry(page: SnapshotPage, path: string, targetRead: () => never): SnapshotPage {
  if (page.kind !== "entries") return page;
  return {
    kind: "entries",
    entries: page.entries.map((entry) => {
      if (entry.path !== path) return entry;
      return Object.defineProperties(
        { ...entry },
        {
          kind: { value: "fifo", enumerable: true },
          path: { get: targetRead, enumerable: true },
          target: { get: targetRead, enumerable: true },
        },
      );
    }),
  };
}

async function countChunks(stream: AsyncIterable<Uint8Array>, count: () => void): Promise<void> {
  for await (const chunk of stream) {
    expect(chunk.byteLength).toBeGreaterThan(0);
    count();
  }
}
interface CompletionProbe {
  delivered: number;
  completed: boolean;
}
async function inspectCompletion(workspace: WorkspaceVfs, probe: CompletionProbe): Promise<void> {
  for await (const event of parseWorkspaceArchive(exportWorkspaceArchive(workspace))) {
    if (event.kind === "data") probe.delivered += event.bytes.length;
    if (event.kind === "complete") probe.completed = true;
  }
}
async function refuseUnsupportedWindow(position: "first-window" | "beyond-window"): Promise<void> {
  const paths =
    position === "first-window"
      ? ["/link"]
      : Array.from({ length: 130 }, (_, i) => `/a${i}`).concat(["/zz-link"]);
  const path = paths.at(-1)!;
  const value = fixture(paths, 0);
  let touched = 0,
    chunks = 0;
  const observed = observe(value.workspace, {
    async page(page) {
      return unsupportedEntry(page, path, () => {
        touched++;
        throw new Error("Must not touch unsupported metadata");
      });
    },
  });
  try {
    const outcome = await capture(
      countChunks(exportWorkspaceArchive(observed.workspace), () => chunks++),
    );
    expect(outcome).toMatchObject({
      kind: "error",
      error: { name: "WorkspaceArchiveError", code: "INVALID" },
    });
    expect(touched).toBe(0);
    expect(chunks).toBe(0);
    expect(observed.counts.pins).toBe(0);
    expect(observed.counts.reads).toBe(0);
    released(value);
  } finally {
    await value.close();
  }
}
for (const position of ["first-window", "beyond-window"] as const)
  test(`N7 broken-provider unknown metadata at ${position} refuses before path/target access or pin`, () =>
    refuseUnsupportedWindow(position));

test("N7 unsupported kind on a later broken-provider scan invalidates delivered bytes without completion", async () => {
  const value = fixture(["/link"], 1);
  let touched = 0;
  const probe: CompletionProbe = { delivered: 0, completed: false };
  const observed = observe(value.workspace, {
    async page(page, scan) {
      if (scan === 1) return page;
      return unsupportedEntry(page, "/link", () => {
        touched++;
        throw new Error("Must not copy raw target");
      });
    },
  });
  try {
    const outcome = await capture(inspectCompletion(observed.workspace, probe));
    expect(outcome).toMatchObject({
      kind: "error",
      error: { name: "WorkspaceArchiveError", code: "INVALID" },
    });
    expect(probe.delivered).toBe(1);
    expect(probe.completed).toBe(false);
    expect(touched).toBe(0);
    expect(observed.counts.pins).toBe(1);
    expect(observed.counts.closed).toBe(1);
    released(value);
  } finally {
    await value.close();
  }
});

test("N7 format refusal and falsy cursor cleanup failure retain both causes after actual close", async () => {
  const value = fixture(["/link"], 0);
  const observed = observe(value.workspace, {
    async page(page) {
      return unsupportedEntry(page, "/link", () => {
        throw new Error("Must refuse before metadata");
      });
    },
    async cursorClose() {
      throw false;
    },
  });
  try {
    const error = await rejected(observed.workspace);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw error;
    expect(error.errors[0]).toMatchObject({ name: "WorkspaceArchiveError", code: "INVALID" });
    expect(error.errors[1]).toBe(false);
    expect(observed.counts.pins).toBe(0);
    released(value);
  } finally {
    await value.close();
  }
});

async function addVirtualLink(value: Fixture, path: string, target: string): Promise<void> {
  const root: number = await value.client.asyncCall("preopen", ["/"]);
  const resolved = await value.client.asyncCall("resolve", [root, path.slice(1), false]);
  if (typeof resolved === "number") throw new Error(`resolve ${resolved}`);
  expect(await value.client.asyncCall("symlink", [resolved, target])).toBe(0);
}
async function selectedEntries(workspace: WorkspaceVfs) {
  const cursor = workspace.snapshot({ includeDirs: true });
  const entries = [];
  try {
    for (;;) {
      const page = await cursor.next();
      if (page.kind === "complete") return { entries, cut: page.cut };
      if (page.kind !== "entries") throw new Error(page.kind);
      entries.push(...page.entries);
    }
  } finally {
    await cursor.close();
  }
}
test("R68 real link leaves preserve raw targets and inode metadata without pin read or readlink", async () => {
  const value = fixture([], 0);
  const targets = [
    "./missing//../item",
    "/dangling",
    "cycle-b",
    "cycle-a",
    "../é/😀/\u{10000}/\u{10ffff}/\\x",
  ];
  const paths = ["/a-relative", "/b-dangling", "/cycle-a", "/cycle-b", "/z-unicode"];
  const readlink = spyOn(value.backend.fs, "readlink");
  try {
    for (const [index, path] of paths.entries()) await addVirtualLink(value, path, targets[index]!);
    const root: number = await value.client.asyncCall("preopen", ["/"]);
    const link = await value.client.asyncCall("resolve", [root, "a-relative", false]);
    if (typeof link === "number" || link.node === undefined) throw new Error("Missing link inode");
    expect(await value.client.asyncCall("setTimes", [link.node, null, 12_345_000_000n])).toBe(0);
    expect(await value.client.asyncCall("setMode", [link.node, 0o400])).toBe(0);
    const selected = await selectedEntries(value.workspace);
    const observed = observe(value.workspace);
    const events = await consume(observed.workspace);
    const entries = events.flatMap((event) => (event.kind === "entry" ? [event.entry] : []));
    expect(entries).toEqual(
      selected.entries.map((entry) => {
        if (entry.kind === "socket") throw new Error("socket not in archive fixture");
        const fields = {
          path: entry.path,
          size: entry.size,
          mode: entry.mode,
          mtime: entry.mtime,
          sourceIdentity: storeIdentity(entry, selected.cut.workspace),
        };
        return entry.kind === "symlink"
          ? { ...fields, kind: "symlink", target: entry.target }
          : { ...fields, kind: entry.kind };
      }),
    );
    expect(events.some((event) => event.kind === "data")).toBe(false);
    expect(events.at(-1)).toEqual({
      kind: "complete",
      summary: {
        entries: 6,
        fileBytes: 0,
        linkTargetBytes: targets.reduce((sum, target) => sum + encoder.encode(target).length, 0),
      },
    });
    expect(observed.counts).toMatchObject({ scans: 2, pins: 0, reads: 0, closed: 0 });
    expect(readlink).not.toHaveBeenCalled();
    released(value);
  } finally {
    readlink.mockRestore();
    await value.close();
  }
});

for (const phase of ["scan", "after-initial", "final-pull", "after-final"] as const) {
  for (const mutation of ["rename", "unlink", "replace"] as const) {
    test(`R68 link ${mutation} at ${phase} respects the completed cut`, async () => {
      const value = fixture([], 0);
      const selected = await (async () => {
        try {
          await addVirtualLink(value, "/link", "./old//missing");
          return await selectedEntries(value.workspace);
        } catch (error) {
          await value.close();
          throw error;
        }
      })();
      let changed = false;
      const mutate = async () => {
        if (changed) return;
        changed = true;
        if (mutation === "rename") return value.client.asyncCall("move", ["/link", "/renamed"]);
        await value.client.asyncCall("remove", ["/link"]);
        if (mutation === "replace") await addVirtualLink(value, "/link", "new-target");
      };
      const observed = observe(value.workspace, {
        async page(page, scan) {
          if (phase === "scan" && scan === 1 && page.kind === "entries") await mutate();
          if (phase === "after-initial" && scan === 1 && page.kind === "complete") await mutate();
          if (phase === "final-pull" && scan === 2 && page.kind === "entries") await mutate();
          if (phase === "after-final" && scan === 2 && page.kind === "complete") await mutate();
          return page;
        },
      });
      const probe: CompletionProbe = { delivered: 0, completed: false };
      try {
        if (phase !== "after-final") {
          const error = await capture(inspectCompletion(observed.workspace, probe));
          expect(error.kind).toBe("error");
          if (error.kind === "error")
            expect(["restart", "resnapshot"]).toContain(refusal(error.error).kind);
          expect(probe.completed).toBe(false);
        } else {
          const events = await consume(observed.workspace);
          const entry = selected.entries.find((item) => item.path === "/link")!;
          expect(events).toContainEqual({
            kind: "entry",
            entry: {
              path: "/link",
              kind: "symlink",
              target: "./old//missing",
              size: entry.size,
              mode: entry.mode,
              mtime: entry.mtime,
              sourceIdentity: storeIdentity(entry, selected.cut.workspace),
            },
          });
          expect(events.at(-1)?.kind).toBe("complete");
        }
        expect(changed).toBe(true);
        expect(observed.counts).toMatchObject({ pins: 0, reads: 0 });
        released(value);
      } finally {
        await value.close();
      }
    });
  }
}
test("R68 selection owns raw primitives rather than mutable provider objects", async () => {
  const value = fixture([], 0);
  const retained: object[] = [];
  const observed = observe(value.workspace, {
    async page(page, scan) {
      if (scan === 1 && page.kind === "entries") retained.push(...page.entries);
      if (scan === 1 && page.kind === "complete")
        retained.forEach((entry) => Object.assign(entry, { target: "changed", mode: 0 }));
      return page;
    },
  });
  try {
    await addVirtualLink(value, "/link", "raw-old");
    const events = await consume(observed.workspace);
    expect(events).toContainEqual({
      kind: "entry",
      entry: expect.objectContaining({
        path: "/link",
        kind: "symlink",
        target: "raw-old",
        mode: 0o600,
      }),
    });
    released(value);
  } finally {
    await value.close();
  }
});
test("R68 target-inclusive successor windows drain every independent link record", async () => {
  const value = fixture([], 0);
  const target = "x".repeat(7900);
  const paths = Array.from({ length: 24 }, (_, i) => `/link-${String(i).padStart(2, "0")}`);
  try {
    for (const path of paths.toReversed()) await addVirtualLink(value, path, target);
    const observed = observe(value.workspace);
    const events = await consume(observed.workspace);
    expect(events.flatMap((event) => (event.kind === "entry" ? [event.entry.path] : []))).toEqual(
      ["/"].concat(paths),
    );
    expect(events.at(-1)).toMatchObject({ kind: "complete", summary: { linkTargetBytes: 189600 } });
    expect(observed.counts.scans).toBe(4);
    expect(observed.counts).toMatchObject({ pins: 0, reads: 0 });
    released(value);
  } finally {
    await value.close();
  }
});
for (const limit of ["page", "window", "target-units"] as const) {
  test(`R68 oversized link ${limit} is not an empty successful export`, async () => {
    const value = fixture([], 0);
    const observed = observe(value.workspace, {
      async page(page) {
        if (page.kind !== "entries") return page;
        const original = page.entries.find((entry) => entry.kind === "symlink");
        if (!original) return page;
        const path = "/link";
        const target = "x".repeat(limit === "page" ? 16000 : 16385);
        const entry = { ...original, path, kind: "symlink" as const, target, size: target.length };
        return {
          kind: "entries",
          entries:
            limit === "page"
              ? Array.from({ length: 5 }, (_, index) => ({
                  ...entry,
                  path: `/l${index}`,
                }))
              : [entry],
        };
      },
    });
    try {
      await addVirtualLink(value, "/link", "x");
      const types: number[] = [];
      const outcome = await capture(
        (async () => {
          for await (const chunk of exportWorkspaceArchive(observed.workspace))
            types.push(chunk[0]!);
        })(),
      );
      expect(outcome).toMatchObject({
        kind: "error",
        error:
          limit === "page"
            ? {
                name: "WorkspaceExportError",
                refusal: { kind: "contract", detail: "Snapshot page bytes exceeded" },
              }
            : { name: "WorkspaceArchiveError", code: "LIMIT" },
      });
      expect(types).not.toContain(5);
      expect(observed.counts).toMatchObject({ pins: 0, reads: 0 });
      released(value);
    } finally {
      await value.close();
    }
  });
}

test("R68 link scan cancellation joins started work and exact falsy cursor cleanup", async () => {
  const value = fixture([], 0);
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const observed = observe(value.workspace, {
    async page() {
      controller.abort(false);
      entered.resolve();
      await gate.promise;
      throw null;
    },
    async cursorClose() {
      closed.resolve();
      throw 0;
    },
  });
  let work: ReturnType<typeof capture> | undefined;
  try {
    await addVirtualLink(value, "/link", "../dangling");
    work = capture(consume(observed.workspace, { signal: controller.signal }));
    await entered.promise;
    await closed.promise;
    let done = false;
    void work.then(() => {
      done = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    gate.resolve();
    const outcome = await work;
    expect(outcome.kind).toBe("error");
    if (outcome.kind !== "error" || !(outcome.error instanceof AggregateError)) throw outcome;
    expect(outcome.error.errors).toEqual([false, 0]);
    expect(observed.counts).toMatchObject({ pins: 0, reads: 0 });
    released(value);
  } finally {
    gate.resolve();
    await work;
    await value.close();
  }
});

function seededLinkFixture(target: string): Fixture {
  const seed = new MemFS();
  const resolved = seed.resolve(seed.preopen("/"), "link", false);
  if (typeof resolved === "number") throw new Error(`resolve ${resolved}`);
  expect(seed.symlink(resolved, target)).toBe(0);
  return publicReadFixture(new MemoryBackend(seed));
}
for (const limit of ["frame", "total"] as const) {
  test(`R68 real link ${limit} refusal emits no END and closes owned resources`, async () => {
    const value = seededLinkFixture(limit === "frame" ? "x".repeat(16385) : "xy");
    const observed = observe(value.workspace);
    try {
      const types: number[] = [];
      const outcome = await capture(
        (async () => {
          for await (const chunk of exportWorkspaceArchive(observed.workspace, {
            budget: {
              maxEntries: 2,
              maxFileBytes: 0,
              maxTotalBytes: limit === "total" ? 1 : 20000,
            },
          }))
            types.push(chunk[0]!);
        })(),
      );
      expect(outcome).toMatchObject({ kind: "error", error: { code: "LIMIT" } });
      if (limit === "total") expect(types).toContain(2);
      expect(types).not.toContain(5);
      expect(observed.counts).toMatchObject({ pins: 0, reads: 0 });
      released(value);
    } finally {
      await value.close();
    }
  });
}
test("R68 public early return at a link leaves the caller projection usable", async () => {
  const value = fixture([], 0);
  const observed = observe(value.workspace);
  const stream = parseWorkspaceArchive(exportWorkspaceArchive(observed.workspace));
  try {
    await addVirtualLink(value, "/link", "./missing");
    for await (const event of stream) {
      if (event.kind === "entry" && event.entry.kind === "symlink") break;
    }
    expect(observed.counts).toMatchObject({ scans: 1, pins: 0, reads: 0 });
    expect((await value.workspace.stat("/")).kind).toBe("ok");
    released(value);
  } finally {
    await stream.return(undefined);
    await value.close();
  }
});

test("R68 each provider target is observed once before retention admission", async () => {
  const value = fixture([], 0);
  let observations = 0;
  const observed = observe(value.workspace, {
    async page(page) {
      if (page.kind !== "entries") return page;
      const entries = page.entries.map((entry) => {
        if (entry.kind !== "symlink") return entry;
        const target = entry.target;
        let reads = 0;
        return Object.defineProperty({ ...entry }, "target", {
          get() {
            observations++;
            if (++reads > 1) throw new Error("Target was read again after admission");
            return target;
          },
        });
      });
      return { kind: "entries", entries };
    },
  });
  try {
    await addVirtualLink(value, "/link", "./missing");
    expect((await consume(observed.workspace)).at(-1)?.kind).toBe("complete");
    expect(observations).toBe(2);
    expect(observed.counts).toMatchObject({ pins: 0, reads: 0 });
    released(value);
  } finally {
    await value.close();
  }
});

for (const phase of ["opening", "pull"]) {
  test(`export maps malformed ${phase} lease metadata to its contract refusal`, async () => {
    const value = fixture();
    const observed = observe(value.workspace, {
      pinStat(stat) {
        if (phase !== "opening") return stat;
        return Object.defineProperty({ ...stat }, "cut", { value: undefined });
      },
      async read(result) {
        if (phase !== "pull" || result.kind !== "ok") return result;
        return {
          kind: "ok",
          value: Object.defineProperty({ ...result.value }, "range", { value: null }),
        };
      },
    });
    try {
      expect(refusal(await rejected(observed.workspace)).kind).toBe("contract");
      expect(observed.counts.closed).toBe(1);
      released(value);
    } finally {
      await value.close();
    }
  });
}
