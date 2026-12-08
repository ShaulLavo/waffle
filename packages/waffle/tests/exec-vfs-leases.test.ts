import { afterEach, expect, test } from "bun:test";
import { createRuntime, Errno, type Runtime } from "../index.js";
import { createRuntimeNetImports } from "../browser/worker/socket-abi.js";
import { WorkerForkController } from "../browser/worker/fork-controller.js";
import { createStandaloneProcImports } from "../browser/worker/standalone-proc-imports.js";
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js";
import { DescriptorTable } from "../core/descriptors.js";
import {
  defaultLauncherAbiSummary,
  inspectDefaultLauncherAbi,
  RUNTIME_FS_SIGNATURES,
  RUNTIME_NET_SIGNATURES,
  RUNTIME_PROC_SIGNATURES,
  WASI_PREVIEW1_SIGNATURES,
} from "../core/preview1-abi.js";
import { Wasi } from "../core/wasi.js";
import { installLibcProfile } from "../core/wasi/libc-profile.js";
import { InterruptModuleCache } from "../interrupt/loader-internal.js";
import { rewriteInterrupts } from "../interrupt/rewriter.js";
import {
  sha256Hex,
  type AdmittedEntry,
  type AdmittedModuleStore,
} from "../interrupt/admitted-store.js";
import { ForkPrecommitCache } from "../browser/process-broker/fork-precommit.js";
import { EXEC_COMPLETION_BYTES, readExecCompletion } from "../proc/exec.js";
import { ProcessABI } from "../proc/abi.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER } from "../vfs/types.js";
import { wasiCat } from "./fixtures/wasi-cat.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { TestVfs } from "./vfs-test-fs.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeRuntime(): Runtime {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  cleanups.push(() => runtime.dispose());
  return runtime;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

function encodeU32(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeStr(text: string): number[] {
  const bytes = Array.from(enc.encode(text));
  return encodeU32(bytes.length).concat(bytes);
}

function encodeSection(id: number, body: readonly number[]): number[] {
  return [id].concat(encodeU32(body.length), body);
}

/** Build a small valid Wasm module with custom types, imports, and exports for ABI tests. */
function buildAbiTestWasm(options: {
  readonly startParams?: readonly number[];
  readonly startResults?: readonly number[];
  readonly exportMemory?: boolean;
  readonly imports?: readonly {
    readonly mod: string;
    readonly name: string;
    readonly params: readonly number[];
    readonly results: readonly number[];
  }[];
}): Uint8Array {
  const imports = options.imports ?? [];
  const startParams = options.startParams ?? [];
  const startResults = options.startResults ?? [];
  const types: { params: readonly number[]; results: readonly number[] }[] = [
    { params: startParams, results: startResults },
  ];
  for (const imp of imports) types.push({ params: imp.params, results: imp.results });
  const typeBody: number[] = encodeU32(types.length);
  for (const t of types) {
    typeBody.push(0x60, ...encodeU32(t.params.length), ...t.params);
    typeBody.push(...encodeU32(t.results.length), ...t.results);
  }
  const sections: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  sections.push(...encodeSection(1, typeBody));
  if (imports.length > 0) {
    const impBody: number[] = encodeU32(imports.length);
    for (let i = 0; i < imports.length; i++) {
      const imp = imports[i]!;
      impBody.push(...encodeStr(imp.mod), ...encodeStr(imp.name), 0x00, ...encodeU32(i + 1));
    }
    sections.push(...encodeSection(2, impBody));
  }
  sections.push(...encodeSection(3, [1, 0])); // 1 local function of type 0 (_start)
  if (options.exportMemory !== false) {
    sections.push(...encodeSection(5, [1, 0x00, 1])); // memory 1 page
  }
  const exports: number[] = [];
  let exportCount = 1;
  exports.push(...encodeStr("_start"), 0x00, ...encodeU32(imports.length));
  if (options.exportMemory !== false) {
    exportCount++;
    exports.push(...encodeStr("memory"), 0x02, 0x00);
  }
  sections.push(...encodeSection(7, encodeU32(exportCount).concat(exports)));
  const body = startResults.length === 0 ? [0x00, 0x0b] : [0x00, 0x41, 0x00, 0x0b];
  sections.push(...encodeSection(10, [1, ...encodeU32(body.length), ...body]));
  return new Uint8Array(sections);
}

/** Minimal WASI Preview 1 module that writes a fixed message to stdout (fd 1) and exits 0. */
function buildHelloWasiWasm(message: string): Uint8Array {
  const msgBytes = Array.from(enc.encode(message));
  const msgPtr = 16;
  const iovPtr = 0;
  const nwrittenPtr = 8;
  // type 0: fd_write (i32, i32, i32, i32) -> i32; type 1: _start () -> ()
  const typeSection = encodeSection(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]);
  const importSection = encodeSection(2, [
    1,
    ...encodeStr("wasi_snapshot_preview1"),
    ...encodeStr("fd_write"),
    0x00,
    0,
  ]);
  const funcSection = encodeSection(3, [1, 1]);
  const memSection = encodeSection(5, [1, 0x00, 1]);
  const exportSection = encodeSection(7, [
    2,
    ...encodeStr("memory"),
    0x02,
    0,
    ...encodeStr("_start"),
    0x00,
    1,
  ]);
  const codeBody = [
    0, // 0 locals
    // i32.store iov[0].buf = msgPtr
    0x41,
    ...encodeU32(iovPtr),
    0x41,
    ...encodeU32(msgPtr),
    0x36,
    2,
    0,
    // i32.store iov[0].len = msgBytes.length
    0x41,
    ...encodeU32(iovPtr + 4),
    0x41,
    ...encodeU32(msgBytes.length),
    0x36,
    2,
    0,
    // call fd_write(1, iovPtr, 1, nwrittenPtr); drop
    0x41,
    1,
    0x41,
    ...encodeU32(iovPtr),
    0x41,
    1,
    0x41,
    ...encodeU32(nwrittenPtr),
    0x10,
    0,
    0x1a,
    0x0b,
  ];
  const codeSection = encodeSection(10, [1, ...encodeU32(codeBody.length), ...codeBody]);
  const dataSection = encodeSection(11, [
    1,
    0,
    0x41,
    ...encodeU32(msgPtr),
    0x0b,
    ...encodeU32(msgBytes.length),
    ...msgBytes,
  ]);
  return new Uint8Array(
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(
      typeSection,
      importSection,
      funcSection,
      memSection,
      exportSection,
      codeSection,
      dataSection,
    ),
  );
}

test("DiskfsDriver never reuses contentVersion/metadataVersion across freezeCommit rollback or reopen", async () => {
  const disk = new FaultingMemoryDisk();
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: "vol-exec" });
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver, type: "diskfs" });
  let closedDriver = false;
  cleanups.push(async () => {
    if (!closedDriver) await driver.release();
  });

  const root = await engine.openRoot("/", {}, ROOT_CALLER);
  const f = await root.open("prog", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o755,
  });
  await f.write(enc.encode("v1"));
  await f.close();
  await driver.sync(0n);

  const committedLease = await engine.acquireExecutableLease("/prog");
  expect(committedLease).toBeDefined();
  const committedContentVer = committedLease!.contentVersion;
  const committedMetaVer = committedLease!.metadataVersion;
  await committedLease!.release();

  // Uncommitted write v2 followed by a recoverable freezeCommit fault triggers rollbackToCommitted().
  const f2 = await root.open("prog", { access: "readwrite", truncate: true });
  await f2.write(enc.encode("v2-uncommitted"));
  await f2.close();
  const uncommittedLease = await engine.acquireExecutableLease("/prog");
  expect(uncommittedLease).toBeDefined();
  const rolledBackContentVer = uncommittedLease!.contentVersion;
  const rolledBackMetaVer = uncommittedLease!.metadataVersion;
  expect(rolledBackContentVer).not.toBe(committedContentVer);
  await uncommittedLease!.release();

  let rollbackNotified = 0;
  const unsub = driver.onRollback(() => {
    rollbackNotified++;
  });
  disk.faults.shortWriteNext = true;
  await expect(driver.sync(0n)).rejects.toThrow();
  expect(rollbackNotified).toBeGreaterThanOrEqual(1);
  unsub();

  // Post-rollback write must NOT recycle the rolled-back contentVersion or metadataVersion.
  const f3 = await root.open("prog", { access: "readwrite", truncate: true });
  await f3.write(enc.encode("v3-post-rollback"));
  await f3.close();
  const postRollbackLease = await engine.acquireExecutableLease("/prog");
  expect(postRollbackLease).toBeDefined();
  expect(postRollbackLease!.contentVersion).not.toBe(rolledBackContentVer);
  expect(postRollbackLease!.contentVersion).not.toBe(committedContentVer);
  expect(postRollbackLease!.metadataVersion).not.toBe(rolledBackMetaVer);
  expect(postRollbackLease!.metadataVersion).not.toBe(committedMetaVer);
  await postRollbackLease!.release();
  await root.close();
  await driver.sync(0n);
  await driver.release();
  closedDriver = true;

  // Clean reopen with the same volumeId advances ownerEpoch floor so new writes never recycle old keys.
  const reopenedDisk = disk.cloneAfterCrash();
  const reopened = await DiskfsDriver.open(reopenedDisk, {
    formatIfEmpty: false,
    volumeId: "vol-exec",
  });
  cleanups.push(() => reopened.release());
  const engine2 = new VfsEngine();
  await engine2.mount({ at: "/", driver: reopened, type: "diskfs" });
  const root2 = await engine2.openRoot("/", {}, ROOT_CALLER);
  const f4 = await root2.open("prog", { access: "readwrite", truncate: true });
  await f4.write(enc.encode("v4-reopen"));
  await f4.close();
  const reopenedLease = await engine2.acquireExecutableLease("/prog");
  expect(reopenedLease).toBeDefined();
  expect(reopenedLease!.contentVersion).not.toBe(postRollbackLease!.contentVersion);
  expect(reopenedLease!.contentVersion).not.toBe(rolledBackContentVer);
  expect(reopenedLease!.contentVersion).not.toBe(committedContentVer);
  await reopenedLease!.release();
  await root2.close();
});

test("DiskfsDriver issues distinct revision tokens across two crash reopens from the same durable checkpoint", async () => {
  const disk = new FaultingMemoryDisk();
  const initial = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: "vol-crash2" });
  const engine0 = new VfsEngine();
  await engine0.mount({ at: "/", driver: initial, type: "diskfs" });
  const r0 = await engine0.openRoot("/", {}, ROOT_CALLER);
  const f0 = await r0.open("prog", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o755,
  });
  await f0.write(enc.encode("durable-v1"));
  await f0.close();
  await initial.sync(0n);
  const preCloseStat = await r0.stat("prog");
  await r0.close();
  await initial.release();

  // Two independent crash reopens from the exact same unchanged durable checkpoint (nothing to clean).
  const openAndMutate = async (payload: string) => {
    const driver = await DiskfsDriver.open(disk.cloneAfterCrash(), {
      formatIfEmpty: false,
      volumeId: "vol-crash2",
    });
    cleanups.push(() => driver.release());
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver, type: "diskfs" });
    const root = await engine.openRoot("/", {}, ROOT_CALLER);
    const f = await root.open("prog", { access: "readwrite", truncate: true });
    await f.write(enc.encode(payload));
    await f.close();
    const lease = await engine.acquireExecutableLease("/prog");
    expect(lease).toBeDefined();
    const snapshot = {
      fileIdentity: lease!.fileIdentity,
      contentVersion: lease!.contentVersion,
      metadataVersion: lease!.metadataVersion,
    };
    await lease!.release();
    await root.close();
    return snapshot;
  };

  // Clean reopen of untouched durable file preserves exact full EntryVersion (`file`, `entry`, `content`, `metadata`)!
  const untouchedDriver = await DiskfsDriver.open(disk.cloneAfterCrash(), {
    formatIfEmpty: false,
    volumeId: "vol-crash2",
  });
  cleanups.push(() => untouchedDriver.release());
  const untouchedEngine = new VfsEngine();
  await untouchedEngine.mount({ at: "/", driver: untouchedDriver, type: "diskfs" });
  const untouchedRoot = await untouchedEngine.openRoot("/", {}, ROOT_CALLER);
  const untouchedStat = await untouchedRoot.stat("prog");
  await untouchedRoot.close();
  // Compare against an independent clean reopen of the exact same durable checkpoint:
  const untouchedDriver2 = await DiskfsDriver.open(disk.cloneAfterCrash(), {
    formatIfEmpty: false,
    volumeId: "vol-crash2",
  });
  cleanups.push(() => untouchedDriver2.release());
  const untouchedEngine2 = new VfsEngine();
  await untouchedEngine2.mount({ at: "/", driver: untouchedDriver2, type: "diskfs" });
  const untouchedRoot2 = await untouchedEngine2.openRoot("/", {}, ROOT_CALLER);
  const untouchedStat2 = await untouchedRoot2.stat("prog");
  await untouchedRoot2.close();
  expect(untouchedStat.version).toEqual(preCloseStat.version);
  expect(untouchedStat2.version).toEqual(preCloseStat.version);

  const firstCrashOpen = await openAndMutate("crash-branch-A");
  const secondCrashOpen = await openAndMutate("crash-branch-B");
  // Same durable inode identity, strictly distinct contentVersion & metadataVersion across
  // independent crash reopens from the unchanged durable checkpoint!
  expect(secondCrashOpen.fileIdentity).toBe(firstCrashOpen.fileIdentity);
  expect(secondCrashOpen.contentVersion).not.toBe(firstCrashOpen.contentVersion);
  expect(secondCrashOpen.metadataVersion).not.toBe(firstCrashOpen.metadataVersion);
  expect(firstCrashOpen.contentVersion).not.toBe(untouchedStat.version.content);
  expect(secondCrashOpen.contentVersion).not.toBe(untouchedStat.version.content);
});

test("cross-mount diskfs rollback during walk and path reconstruction retries cleanly, and concurrent chmod -x / write only linearizes legally", async () => {
  const disk = new FaultingMemoryDisk();
  const diskDriver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: "vol-xmount" });
  cleanups.push(() => diskDriver.release());
  const tmpDriver = new TmpfsDriver({ rootMode: 0o755 });
  cleanups.push(() => tmpDriver.release());
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: diskDriver, type: "diskfs" });
  const root = await engine.openRoot("/", {}, ROOT_CALLER);
  await root.mkdir("t", { mode: 0o755 });
  await root.mkdir("dir", { mode: 0o755 });
  await root.symlink("/t/sub/app.wasm", "dir/link");
  await root.close();
  await diskDriver.sync(0n);
  await engine.mount({ at: "/t", driver: tmpDriver, type: "tmpfs" });
  const tRoot = await engine.openRoot("/t", {}, ROOT_CALLER);
  await tRoot.mkdir("sub", { mode: 0o755 });
  await tRoot.close();
  const tf = await engine.openPath(
    "/t/sub/app.wasm",
    { access: "write", create: true, exclusive: true, mode: 0o755 },
    ROOT_CALLER,
  );
  await tf.write(enc.encode("\0asm-v1"));
  await tf.close();

  // Write dirty files on diskfs BEFORE calling acquireExecutableLease so triggering diskDriver.sync(0n)
  // inside the mid-walk hook exercises a real background diskfs rollback without re-entering runSerializedMutation!
  const dirty1 = await engine.openPath(
    "/dir/dirty",
    { access: "write", create: true, exclusive: true, mode: 0o644 },
    ROOT_CALLER,
  );
  await dirty1.write(enc.encode("roll-me-back"));
  await dirty1.close();

  // 1. Mid-walk diskfs rollback during tmpfs captureRevision retries cleanly.
  let captureHookFired = false;
  let injectMidWalkRollback = true;
  const origCapture = tmpDriver.captureRevision.bind(tmpDriver);
  tmpDriver.captureRevision = async (caller, ino) => {
    const rev = await origCapture(caller, ino);
    if (injectMidWalkRollback) {
      injectMidWalkRollback = false;
      captureHookFired = true;
      disk.faults.shortWriteNext = true;
      await diskDriver.sync(0n).catch(() => {});
    }
    return rev;
  };
  const leaseAfterMidWalk = await engine.acquireExecutableLease("/dir/link");
  expect(captureHookFired).toBe(true);
  expect(leaseAfterMidWalk).toBeDefined();
  expect(leaseAfterMidWalk!.path).toBe("/t/sub/app.wasm");
  expect(dec.decode(await leaseAfterMidWalk!.readAll(1024))).toBe("\0asm-v1");
  await leaseAfterMidWalk!.release();

  // 2. Rollback + ENOENT throw inside `tmpDriver.getDirectoryParent` (reconstructing `/t/sub`):
  //    epoch advanced -> retries cleanly and hook MUST actually fire!
  const dirty2 = await engine.openPath(
    "/dir/dirty2",
    { access: "write", create: true, exclusive: true, mode: 0o644 },
    ROOT_CALLER,
  );
  await dirty2.write(enc.encode("roll-me-back-2"));
  await dirty2.close();
  let parentHookFired = false;
  let injectParentRollback = true;
  const { VfsErrnoError } = await import("../vfs/errno.js");
  const origParent = tmpDriver.getDirectoryParent.bind(tmpDriver);
  tmpDriver.getDirectoryParent = async (ino) => {
    if (injectParentRollback) {
      injectParentRollback = false;
      parentHookFired = true;
      disk.faults.shortWriteNext = true;
      await diskDriver.sync(0n).catch(() => {});
      throw new VfsErrnoError(Errno.ENOENT, "rolled back ancestor");
    }
    return origParent(ino);
  };
  const leaseAfterPathRetry = await engine.acquireExecutableLease("/dir/link");
  expect(parentHookFired).toBe(true);
  expect(leaseAfterPathRetry).toBeDefined();
  expect(leaseAfterPathRetry!.path).toBe("/t/sub/app.wasm");
  await leaseAfterPathRetry!.release();

  // 3. Genuine ENOENT from `getDirectoryParent` WITHOUT any rollback MUST NOT be swallowed.
  let genuineErrFired = false;
  tmpDriver.getDirectoryParent = async () => {
    genuineErrFired = true;
    throw new VfsErrnoError(Errno.ENOENT, "genuine detached ancestor");
  };
  expect(await caught(engine.acquireExecutableLease("/dir/link"))).toMatchObject({
    errno: Errno.ENOENT,
  });
  expect(genuineErrFired).toBe(true);
  tmpDriver.getDirectoryParent = origParent;
  tmpDriver.captureRevision = origCapture;

  // 4. Explicitly gated chmod -x / write interleave proving BOTH legal linearization orders:
  // Order A: acquire enters runSerializedMutation first (paused inside captureRevision),
  //          chmod 0o644 + write v2 queue behind it -> acquire sees v1 bytes; next acquire fails EACCES!
  const capEntered = Promise.withResolvers<void>();
  const capRelease = Promise.withResolvers<void>();
  let holdCap = true;
  tmpDriver.captureRevision = async (caller, ino) => {
    const rev = await origCapture(caller, ino);
    if (holdCap) {
      holdCap = false;
      capEntered.resolve();
      await capRelease.promise;
    }
    return rev;
  };
  const orderALease = engine.acquireExecutableLease("/t/sub/app.wasm");
  await capEntered.promise;
  const orderAChmod = engine.chmodPath("/t/sub/app.wasm", 0o644, ROOT_CALLER);
  const orderAWrite = (async () => {
    await orderAChmod;
    const wf = await engine.openPath(
      "/t/sub/app.wasm",
      { access: "write", truncate: true },
      ROOT_CALLER,
    );
    await wf.write(enc.encode("\0asm-v2-after-chmod-x"));
    await wf.close();
  })();
  capRelease.resolve();
  const [leaseA] = await Promise.all([orderALease, orderAWrite]);
  tmpDriver.captureRevision = origCapture;
  expect(leaseA).toBeDefined();
  expect(dec.decode(await leaseA!.readAll(1024))).toBe("\0asm-v1");
  await leaseA!.release();
  expect(await caught(engine.acquireExecutableLease("/t/sub/app.wasm"))).toMatchObject({
    errno: Errno.EACCES,
  });

  // Order B: chmod 0o644 enters runSerializedMutation first (paused inside apply),
  //          acquire queues behind it -> acquire MUST fail EACCES (never sees v2)!
  await engine.chmodPath("/t/sub/app.wasm", 0o755, ROOT_CALLER);
  const applyEntered = Promise.withResolvers<void>();
  const applyRelease = Promise.withResolvers<void>();
  let holdApply = true;
  const origApply = tmpDriver.apply.bind(tmpDriver);
  tmpDriver.apply = async (caller, tx) => {
    if (holdApply && tx.kind === "chmod") {
      holdApply = false;
      applyEntered.resolve();
      await applyRelease.promise;
    }
    return origApply(caller, tx);
  };
  const orderBChmod = engine.chmodPath("/t/sub/app.wasm", 0o644, ROOT_CALLER);
  await applyEntered.promise;
  const orderBAcquire = engine.acquireExecutableLease("/t/sub/app.wasm");
  applyRelease.resolve();
  await orderBChmod;
  tmpDriver.apply = origApply;
  expect(await caught(orderBAcquire)).toMatchObject({ errno: Errno.EACCES });
});

test("matchFileContentOp pins under runSerializedMutation so path replacement + alias write cannot certify the former inode", async () => {
  const engine = new VfsEngine();
  const driver = new TmpfsDriver({ rootMode: 0o755 });
  cleanups.push(() => driver.release());
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  const root = await engine.openRoot("/", {}, ROOT_CALLER);
  const fa = await root.open("manifest", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o755,
  });
  await fa.write(enc.encode("old-bytes"));
  await fa.close();
  await root.link("manifest", "alias");
  const fb = await root.open("replacement", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o755,
  });
  await fb.write(enc.encode("different-new-file"));
  await fb.close();

  // Pause inside lookup so a concurrent rename replaces /manifest with /replacement and mutates
  // the former inode via /alias to "target-marker" if matchFileContentOp weren't serialized!
  const lookupEntered = Promise.withResolvers<void>();
  const lookupRelease = Promise.withResolvers<void>();
  let holdNextLookup = true;
  const origLookup = driver.lookup.bind(driver);
  driver.lookup = async (caller, dir, name) => {
    const res = await origLookup(caller, dir, name);
    if (holdNextLookup && dec.decode(name) === "manifest") {
      holdNextLookup = false;
      lookupEntered.resolve();
      await lookupRelease.promise;
    }
    return res;
  };

  const matchPromise = engine.matchFileContent("/manifest", enc.encode("target-marker"));
  await lookupEntered.promise;
  // Queue rename + write to /alias while matchFileContentOp is inside runSerializedMutation:
  // both mutations MUST queue behind matchFileContentOp's lookup+pin turn!
  const replaceAndMutate = (async () => {
    await root.rename("replacement", "manifest");
    const falias = await root.open("alias", { access: "write", truncate: true });
    await falias.write(enc.encode("target-marker"));
    await falias.close();
  })();
  await Promise.resolve();
  lookupRelease.resolve();
  const [matchResult] = await Promise.all([matchPromise, replaceAndMutate]);
  driver.lookup = origLookup;
  // /manifest held "old-bytes" before rename and "different-new-file" after rename — NEVER "target-marker"!
  expect(matchResult.matched).toBe(false);
  await root.close();
});

test("TmpfsDriver remount issues distinct fileIdentity and O(1) shared revision pages drop on mutation", async () => {
  const engine = new VfsEngine();
  const rootDriver = new TmpfsDriver({ rootMode: 0o755 });
  await engine.mount({ at: "/", driver: rootDriver, type: "tmpfs" });
  const root = await engine.openRoot("/", {}, ROOT_CALLER);
  await root.mkdir("m", { mode: 0o755 });
  await root.close();

  const firstMount = new TmpfsDriver({ rootMode: 0o755 });
  const mount1 = await engine.mount({ at: "/m", driver: firstMount, type: "tmpfs" });
  const m1Root = await engine.openRoot("/m", {}, ROOT_CALLER);
  const f1 = await m1Root.open("bin", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o755,
  });
  const payload = new Uint8Array(64 * 1024);
  payload.set(enc.encode("\0asm-payload-v1"));
  await f1.write(payload);
  await f1.close();
  await m1Root.close();

  // Sequential acquire/release reuses shared revision page map without copying; concurrent overwrite sees old pinned bytes.
  const leaseA = await engine.acquireExecutableLease("/m/bin");
  expect(leaseA).toBeDefined();
  const idA = leaseA!.fileIdentity;
  const verA = leaseA!.contentVersion;
  await leaseA!.release();

  const leaseB = await engine.acquireExecutableLease("/m/bin");
  expect(leaseB).toBeDefined();
  expect(leaseB!.fileIdentity).toBe(idA);
  expect(leaseB!.contentVersion).toBe(verA);

  // Overwrite while leaseB is pinned: leaseB still reads v1 bytes, while a new lease sees v2.
  const m1Write = await engine.openPath("/m/bin", { access: "write", truncate: true }, ROOT_CALLER);
  await m1Write.write(enc.encode("v2-mutated"));
  await m1Write.close();
  const leaseBBytes = await leaseB!.readAll(128 * 1024);
  expect(leaseBBytes.byteLength).toBe(payload.byteLength);
  expect(dec.decode(leaseBBytes.subarray(0, 15))).toBe("\0asm-payload-v1");
  await leaseB!.release();

  const leaseC = await engine.acquireExecutableLease("/m/bin");
  expect(leaseC).toBeDefined();
  expect(leaseC!.contentVersion).not.toBe(verA);
  expect(dec.decode(await leaseC!.readAll(1024))).toBe("v2-mutated");
  await leaseC!.release();

  await engine.unmount(mount1.id);
  await firstMount.release();

  // Remount a fresh TmpfsDriver at the exact same mountpoint: fileIdentity MUST be strictly distinct.
  const secondMount = new TmpfsDriver({ rootMode: 0o755 });
  const mount2 = await engine.mount({ at: "/m", driver: secondMount, type: "tmpfs" });
  const f2 = await engine.openPath(
    "/m/bin",
    { access: "write", create: true, exclusive: true, mode: 0o755 },
    ROOT_CALLER,
  );
  await f2.write(enc.encode("remounted"));
  await f2.close();
  const leaseRemount = await engine.acquireExecutableLease("/m/bin");
  expect(leaseRemount).toBeDefined();
  expect(leaseRemount!.fileIdentity).not.toBe(idA);
  await leaseRemount!.release();

  await engine.unmount(mount2.id);
  await secondMount.release();
  await rootDriver.release();
});

test("noexec mounts (tmpfs public option, diskfs, bind inheritance, symlink, and shebang target) fail EACCES", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  const wasm = buildHelloWasiWasm("hi\n");

  await runtime.filesystem.mkdirp("/noexec-tmp");
  await runtime.mounts.mount({ type: "tmpfs", at: "/noexec-tmp", noexec: true });
  await runtime.filesystem.writeFile("/noexec-tmp/raw.wasm", wasm, { mode: 0o755 });
  const resNoexec = await runtime.run("/noexec-tmp/raw.wasm");
  expect(resNoexec.exit).toMatchObject({ kind: "start-failed", error: "EACCES" });

  // Bind-mounting a noexec mount inherits noexec.
  await runtime.filesystem.mkdirp("/bind-noexec");
  const noexecSrc = await runtime.filesystem.root("/noexec-tmp");
  await runtime.mounts.bind(noexecSrc, "/bind-noexec", { readOnly: false });
  await noexecSrc.close();
  const resBind = await runtime.run("/bind-noexec/raw.wasm");
  expect(resBind.exit).toMatchObject({ kind: "start-failed", error: "EACCES" });

  // Symlink from executable mount into noexec mount fails EACCES.
  const root = await runtime.filesystem.root("/");
  await root.symlink("/noexec-tmp/raw.wasm", "link-to-noexec");
  await root.close();
  const resLink = await runtime.run("/link-to-noexec");
  expect(resLink.exit).toMatchObject({ kind: "start-failed", error: "EACCES" });

  // Shebang script on executable mount targeting an interpreter on a noexec mount fails EACCES.
  await runtime.filesystem.writeFile("/run-noexec-interp", "#!/noexec-tmp/raw.wasm\n", {
    mode: 0o755,
  });
  const tables: DescriptorTable[] = [];
  cleanups.push(() => {
    for (const t of tables) t.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.exec("/run-noexec-interp", ["run"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(await shell.access("/noexec-tmp/raw.wasm")).toBe(-2);
  expect(await shell.access("/run-noexec-interp")).toBe(-2);

  // Diskfs mount with noexec: true rejects at VfsEngine directly.
  const engine = new VfsEngine();
  const disk = new FaultingMemoryDisk();
  const diskDriver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: "vol-noexec" });
  cleanups.push(() => diskDriver.release());
  await engine.mount({ at: "/", driver: diskDriver, type: "diskfs", noexec: true });
  const df = await engine.openPath(
    "/app.wasm",
    { access: "write", create: true, exclusive: true, mode: 0o755 },
    ROOT_CALLER,
  );
  await df.write(wasm);
  await df.close();
  expect(await caught(engine.acquireExecutableLease("/app.wasm"))).toMatchObject({
    errno: Errno.EACCES,
  });
  expect(await caught(engine.probeExecutable("/app.wasm"))).toMatchObject({
    errno: Errno.EACCES,
  });
});

test("raw VFS \\0asm executes via runtime.run, guest spawn, and execve after chmod +x with zero leaked leases", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  const helloWasm = buildHelloWasiWasm("hello-raw-vfs\n");

  // Non-executable 0o644 raw Wasm fails EACCES; chmod 0o755 enables immediate execution.
  await runtime.filesystem.writeFile("/tmp/hello.wasm", helloWasm, { mode: 0o644 });
  const denied = await runtime.run("/tmp/hello.wasm");
  expect(denied.exit).toMatchObject({ kind: "start-failed", error: "EACCES" });

  await runtime.filesystem.chmod("/tmp/hello.wasm", 0o755);
  const runResult = await runtime.run("/tmp/hello.wasm");
  expect(runResult.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(dec.decode(runResult.stdout.bytes)).toBe("hello-raw-vfs\n");

  // Guest-mode command scope also admits raw VFS \0asm.
  const guestResult = await runtime.run("/tmp/hello.wasm", [], { programs: "guest" });
  expect(guestResult.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(dec.decode(guestResult.stdout.bytes)).toBe("hello-raw-vfs\n");

  // Guest spawn + access via program shell also executes raw VFS \0asm.
  const tables: DescriptorTable[] = [];
  cleanups.push(() => {
    for (const t of tables) t.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.access("/tmp/hello.wasm")).toBe(0);
  expect(await shell.exec("/tmp/hello.wasm", ["hello"])).toEqual({
    kind: "exited",
    code: 0,
    status: 0,
  });
});

test("precommit static Preview 1 ABI validation rejects invalid raw VFS Wasm with ENOEXEC", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();

  // 1. Wrong-typed _start (i32) -> ()
  const badStart = buildAbiTestWasm({ startParams: [0x7f] });
  await runtime.filesystem.writeFile("/tmp/bad-start.wasm", badStart, { mode: 0o755 });
  expect((await runtime.run("/tmp/bad-start.wasm")).exit).toMatchObject({
    kind: "start-failed",
    error: "ENOEXEC",
  });

  // 2. Missing exported linear memory
  const noMem = buildAbiTestWasm({ exportMemory: false });
  await runtime.filesystem.writeFile("/tmp/no-mem.wasm", noMem, { mode: 0o755 });
  expect((await runtime.run("/tmp/no-mem.wasm")).exit).toMatchObject({
    kind: "start-failed",
    error: "ENOEXEC",
  });

  // 3. Unknown import namespace/name
  const badImport = buildAbiTestWasm({
    imports: [{ mod: "env", name: "mystery", params: [], results: [] }],
  });
  await runtime.filesystem.writeFile("/tmp/bad-import.wasm", badImport, { mode: 0o755 });
  expect((await runtime.run("/tmp/bad-import.wasm")).exit).toMatchObject({
    kind: "start-failed",
    error: "ENOEXEC",
  });

  // 4. Known Preview 1 import with wrong signature (proc_exit takes i32, not ())
  const badSig = buildAbiTestWasm({
    imports: [{ mod: "wasi_snapshot_preview1", name: "proc_exit", params: [], results: [] }],
  });
  await runtime.filesystem.writeFile("/tmp/bad-sig.wasm", badSig, { mode: 0o755 });
  expect((await runtime.run("/tmp/bad-sig.wasm")).exit).toMatchObject({
    kind: "start-failed",
    error: "ENOEXEC",
  });

  // 5. Guest-declared runtime_proc.__waffle_fatal is refused in source bytes
  const guestFatal = buildAbiTestWasm({
    imports: [{ mod: "runtime_proc", name: "__waffle_fatal", params: [], results: [0x7f] }],
  });
  expect(inspectDefaultLauncherAbi(guestFatal, { allowInjectedFatal: false }).valid).toBe(false);
  expect(inspectDefaultLauncherAbi(guestFatal, { allowInjectedFatal: true }).valid).toBe(true);

  // 6. Live caller image survives rejected in-place execve (`ProcessSupervisor.beginReplacement`)
  //    AND ForkPrecommitCache fork-exec resolution with -ENOEXEC (-45), keeping original image alive.
  const okAfterBadBytes = buildHelloWasiWasm("alive\n");
  const precommit = new ForkPrecommitCache();
  cleanups.push(() => precommit.dispose());
  const sender = createWorkerProcessTransport({ capacity: 4 });
  const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES);
  const directCache = new InterruptModuleCache(4);
  const { ExecutableBindingStore } = await import("../proc/bindings.js");
  const rawFiles = new Map<string, Uint8Array>([
    ["/tmp/bad-sig.wasm", badSig],
    ["/tmp/ok-after-bad.wasm", okAfterBadBytes],
  ]);
  const badRegistry = new ExecutableRegistry({
    bindings: new ExecutableBindingStore({
      statFileIdentity: async () => undefined,
      inFlightHostWrite: () => undefined,
      setHostWriteObserver: () => {},
    }),
    acquireLease: async (path) => {
      const bytes = rawFiles.get(path);
      if (!bytes) return undefined;
      return {
        path,
        fileIdentity: `f:${path}`,
        contentVersion: "c:1",
        size: bytes.byteLength,
        prefix: bytes.subarray(0, 8),
        retain() {},
        readAll: async () => new Uint8Array(bytes),
        release() {},
      };
    },
    probe: async () => undefined,
    compileRawWasm: (lease) =>
      directCache.compileRevision(
        `${lease.fileIdentity}\0${lease.contentVersion}`,
        lease.size,
        () => lease.readAll(lease.size),
        () => "ordinary",
      ),
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      threads: "refuse",
      launch: () => ({ terminate() {} }),
    }),
  });
  // 6a. In-image `execve` replacement on a live process rejects bad-sig with -45 (-ENOEXEC)
  //     without installing a replacement or killing the original process; a subsequent execve
  //     on the EXACT SAME live process succeeds!
  let installedImages = 0;
  let discardedCalls = 0;
  const execSupervisor = new ProcessSupervisor({
    registry: badRegistry,
    stopImage: async () => {},
    launch: (ctx) => {
      ctx.started();
      return { terminate() {} };
    },
  });
  cleanups.push(() => execSupervisor.dispose());
  const callerPid = execSupervisor.createRoot();
  const initialGen = execSupervisor.get(callerPid)!.image.generation;
  execSupervisor.stageReplacement(callerPid, Promise.resolve());
  const badExecDone = Promise.withResolvers<number>();
  const badFds = new DescriptorTable();
  cleanups.push(() => badFds.dispose());
  execSupervisor.beginReplacement(callerPid, {
    request: {
      executable: "/tmp/bad-sig.wasm",
      argv: ["/tmp/bad-sig.wasm"],
      env: {},
      cwd: "/",
      fds: [],
    },
    descriptors: badFds,
    complete: (result) => badExecDone.resolve(result),
    install: () => {
      installedImages++;
    },
    discard: () => {
      discardedCalls++;
    },
  });
  expect(await badExecDone.promise).toBe(-45);
  expect(installedImages).toBe(0);
  expect(discardedCalls).toBe(1);
  // Original caller image is STILL live and unchanged!
  expect(execSupervisor.get(callerPid)?.state).toBe("running");
  expect(execSupervisor.get(callerPid)?.image.generation).toBe(initialGen);

  // Follow-up execve on the EXACT SAME live callerPid with valid raw Wasm succeeds and replaces image!
  execSupervisor.stageReplacement(callerPid, Promise.resolve());
  const okExecDone = Promise.withResolvers<number>();
  const okInstalled = Promise.withResolvers<void>();
  const okFds = new DescriptorTable();
  cleanups.push(() => okFds.dispose());
  execSupervisor.beginReplacement(callerPid, {
    request: {
      executable: "/tmp/ok-after-bad.wasm",
      argv: ["/tmp/ok-after-bad.wasm"],
      env: {},
      cwd: "/",
      fds: [],
    },
    descriptors: okFds,
    complete: (result) => okExecDone.resolve(result),
    install: () => {
      installedImages++;
      okInstalled.resolve();
    },
    discard: () => {
      discardedCalls++;
    },
  });
  expect(await okExecDone.promise).toBe(0);
  // Acknowledge the ready replacement for `initialGen` so stopImage -> install promotes the new image!
  await execSupervisor.acknowledgeReplacement(callerPid, initialGen);
  await okInstalled.promise;
  expect(installedImages).toBe(1);
  expect(execSupervisor.get(callerPid)?.image.generation).toBeGreaterThan(initialGen);

  // 6b. ForkPrecommitCache rejects raw VFS bad-sig with -ENOEXEC (-45).
  await precommit.handleResolve(
    {
      type: "runtime-proc",
      operation: "fork-exec-resolve",
      transport: sender,
      requestId: 9,
      reservationPid: 11,
      executable: "/tmp/bad-sig.wasm",
      cwd: "/",
      argv: ["/tmp/bad-sig.wasm"],
      completion,
    },
    sender,
    9,
    { registry: badRegistry, executableName: "/tmp/bad-sig.wasm", active: () => true },
  );
  expect(readExecCompletion(completion)?.result).toBe(-45);

  // 7. CacheStorage reuse() attaches static ABI summary (allowInjectedFatal: true) for BOTH
  //    a cached wrong-signature recognized import (rejected) AND a valid Preview 1 module (accepted),
  //    proving reuse() hit the store without falling back to fresh compile (0 new `put()` calls).
  const storeEntries = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; admittedSha256: string }
  >();
  let written = Promise.withResolvers<void>();
  let openHits = 0;
  let putCalls = 0;
  const fakeStore: AdmittedModuleStore = {
    async open(sourceSha256, profile = "ordinary"): Promise<AdmittedEntry | undefined> {
      const saved = storeEntries.get(`${profile}:${sourceSha256}`);
      if (!saved) return undefined;
      openHits++;
      return {
        admittedSha256: saved.admittedSha256,
        response: new Response(saved.bytes.slice(), {
          headers: { "content-type": "application/wasm" },
        }),
      };
    },
    async put(sourceSha256, admitted, profile = "ordinary") {
      putCalls++;
      storeEntries.set(`${profile}:${sourceSha256}`, {
        bytes: admitted.slice(),
        admittedSha256: await sha256Hex(admitted),
      });
      written.resolve();
    },
    async evict(sourceSha256, profile = "ordinary") {
      storeEntries.delete(`${profile}:${sourceSha256}`);
    },
  };
  const cache1 = new InterruptModuleCache(8, fakeStore);
  await cache1.compile(badSig, "ordinary");
  await written.promise;
  expect(storeEntries.size).toBe(1);
  expect(putCalls).toBe(1);
  const cache2 = new InterruptModuleCache(8, fakeStore);
  const reusedBadSig = await cache2.compile(badSig, "ordinary");
  expect(openHits).toBe(1);
  expect(putCalls).toBe(1); // MUST NOT fall back to fresh compile!
  expect(reusedBadSig).toBeInstanceOf(WebAssembly.Module);
  expect(defaultLauncherAbiSummary(reusedBadSig)?.valid).toBe(false);

  written = Promise.withResolvers<void>();
  const validSource = wasiCat();
  await cache1.compile(validSource, "ordinary");
  await written.promise;
  expect(storeEntries.size).toBe(2);
  expect(putCalls).toBe(2);
  const reusedValid = await cache2.compile(validSource, "ordinary");
  expect(openHits).toBe(2);
  expect(putCalls).toBe(2); // MUST NOT fall back to fresh compile!
  expect(reusedValid).toBeInstanceOf(WebAssembly.Module);
  expect(defaultLauncherAbiSummary(reusedValid)?.valid).toBe(true);
  expect(inspectDefaultLauncherAbi(validSource, { allowInjectedFatal: false }).valid).toBe(true);
});

test("core/preview1-abi.ts signature tables match real Worker linker imports and independent ABI declarations 1:1", async () => {
  const fs = new TestVfs();
  cleanups.push(() => fs.close());
  const wasi = new Wasi({
    fs,
    preopens: { "/": "/" },
    args: [],
    env: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  cleanups.push(() => wasi.descriptors.dispose());
  installLibcProfile(wasi);

  const registry = new ExecutableRegistry();
  const supervisor = new ProcessSupervisor({
    registry,
    launch: () => ({ terminate() {} }),
  });
  cleanups.push(() => supervisor.dispose());
  const pid = supervisor.createRoot();
  const rec = supervisor.get(pid)!;
  const mem = new WebAssembly.Memory({ initial: 1 });
  const procAbi = new ProcessABI({
    processIdentity: rec.processIdentity,
    memory: mem,
    descriptors: wasi.descriptors,
    fs,
    pid,
    service: supervisor,
    signals: rec,
  });
  const netImports = createRuntimeNetImports({
    client: {} as never,
    host: fs,
    descriptors: wasi.descriptors,
    memory: () => mem,
    checkActive: () => {},
  });

  const forkController = new WorkerForkController({
    rebindMemory: () => {},
    setSnapshotBytes: () => {},
  } as never);
  const baseProcImports = createStandaloneProcImports({
    forkController,
    wasi: () => wasi,
    inherited: () => [],
    dispatcher: new SignalDispatcher({ signalView: () => undefined, checkFatal: () => {} }),
    fatal: () => 0,
    defaultSignal: () => {},
    checkActive: () => {},
    checkFatal: () => {},
    parkIfStopped: () => {},
  }).imports;
  const mergedProc: Record<string, unknown> = { ...baseProcImports, ...procAbi.imports };
  const mergedProcKeys = Object.keys(mergedProc)
    .filter((k) => k !== "__waffle_fatal")
    .toSorted();

  const sortedKeys = (obj: object) => Object.keys(obj).toSorted();
  const wasiInternals = wasi as unknown as {
    functions(): Record<string, (...args: never[]) => number | void>;
    filesystem: Record<string, unknown>;
    extension: Record<string, unknown>;
  };
  const wasiPreview1 = wasiInternals.functions();
  const mergedFs: Record<string, unknown> = {
    ...wasiInternals.filesystem,
    ...wasiInternals.extension,
  };
  const runtimeFsKeys = sortedKeys(mergedFs);
  expect(Array.from(WASI_PREVIEW1_SIGNATURES.keys()).toSorted()).toEqual(Wasi.implemented());
  expect(Array.from(RUNTIME_FS_SIGNATURES.keys()).toSorted()).toEqual(runtimeFsKeys);
  expect(Array.from(RUNTIME_PROC_SIGNATURES.keys()).toSorted()).toEqual(mergedProcKeys);
  expect(Array.from(RUNTIME_NET_SIGNATURES.keys()).toSorted()).toEqual(sortedKeys(netImports));

  // Typed parity: build a real Wasm module importing EVERY signature from all 4 namespaces,
  // verify static validator + interrupt rewriter admit it, and instantiate against real linker objects.
  const allImports: {
    mod: string;
    name: string;
    params: readonly number[];
    results: readonly number[];
  }[] = [];
  const namespaces: readonly [
    string,
    ReadonlyMap<
      string,
      { readonly params: readonly number[]; readonly results: readonly number[] }
    >,
    Record<string, unknown>,
  ][] = [
    ["wasi_snapshot_preview1", WASI_PREVIEW1_SIGNATURES, wasiPreview1],
    ["runtime_fs", RUNTIME_FS_SIGNATURES, mergedFs],
    ["runtime_proc", RUNTIME_PROC_SIGNATURES, mergedProc],
    ["runtime_net", RUNTIME_NET_SIGNATURES, netImports as Record<string, unknown>],
  ];
  // 1. Independent exact-arity check against the real Worker linker implementations.
  //    Only the explicit `fdOp`/rest-argument wrappers below have reduced JS `.length`;
  //    every other function across all four namespaces must match exact Wasm arity.
  const wrappedImplArity = new Map<string, number>([
    ["wasi_snapshot_preview1.fd_advise", 1],
    ["wasi_snapshot_preview1.fd_allocate", 1],
    ["wasi_snapshot_preview1.fd_fdstat_set_flags", 1],
    ["wasi_snapshot_preview1.fd_filestat_get", 1],
    ["wasi_snapshot_preview1.fd_filestat_set_size", 1],
    ["wasi_snapshot_preview1.fd_filestat_set_times", 1],
    ["wasi_snapshot_preview1.fd_pread", 1],
    ["wasi_snapshot_preview1.fd_pwrite", 1],
    ["wasi_snapshot_preview1.fd_read", 1],
    ["wasi_snapshot_preview1.fd_readdir", 1],
    ["wasi_snapshot_preview1.fd_tell", 1],
    ["wasi_snapshot_preview1.fd_write", 1],
    ["wasi_snapshot_preview1.proc_raise", 0],
    ["runtime_fs.fd_filestat_set_mode", 1],
  ]);
  for (const [mod, table, impls] of namespaces) {
    for (const [name, sig] of table) {
      const fnImpl = impls[name];
      expect(typeof fnImpl, `${mod}.${name} must be a function`).toBe("function");
      const expectedArity = wrappedImplArity.get(`${mod}.${name}`) ?? sig.params.length;
      expect((fnImpl as (...args: unknown[]) => unknown).length, `${mod}.${name} arity`).toBe(
        expectedArity,
      );
      allImports.push({ mod, name, params: sig.params, results: sig.results });
    }
  }

  // 2. Independent guest/host typed declaration cross-checks using strict type allowlists:
  //    a) Parse Rust `#[link(wasm_import_module = "runtime_proc")]` extern declarations in
  //       `packages/process-consumer/src/wasi.rs` and verify exact Wasm param & result types.
  const RUST_WASM_TYPES = new Map<string, number>([
    ["i32", 0x7f],
    ["u32", 0x7f],
    ["usize", 0x7f],
    ["isize", 0x7f],
    ["*const u8", 0x7f],
    ["*mut u8", 0x7f],
    ["i64", 0x7e],
    ["u64", 0x7e],
  ]);
  const mapRustType = (t: string): number => {
    const wasmType = RUST_WASM_TYPES.get(t);
    if (wasmType === undefined) throw new Error(`Unsupported Rust Wasm ABI type: ${t}`);
    return wasmType;
  };
  const parseTypedParams = (raw: string, mapType: (t: string) => number): number[] => {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => mapType(p.split(":")[1]!.trim()));
  };
  const wasiRs = await Bun.file(
    new URL("../../process-consumer/src/wasi.rs", import.meta.url),
  ).text();
  const rustImportBlock = wasiRs.match(
    /#\[link\(wasm_import_module\s*=\s*"runtime_proc"\)\][\s\S]*?unsafe extern "C"\s*\{([\s\S]*?)\}/,
  );
  expect(rustImportBlock).not.toBeNull();
  const rustFnMatches = Array.from(
    rustImportBlock![1]!.matchAll(/fn\s+([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*->\s*([a-z0-9_]+)\s*;/g),
  );
  expect(rustFnMatches.length).toBeGreaterThanOrEqual(10);
  for (const match of rustFnMatches) {
    const fnName = match[1]!;
    const params = parseTypedParams(match[2]!, mapRustType);
    const results = [mapRustType(match[3]!.trim())];
    expect(RUNTIME_PROC_SIGNATURES.get(fnName), `process-consumer runtime_proc.${fnName}`).toEqual({
      params,
      results,
    });
  }

  //    b) Parse TypeScript method signatures in `browser/worker/socket-abi.ts` and verify every
  //       `runtime_net` method's exact param types (`number` -> i32, `bigint` -> i64) and return type.
  const TS_WASM_TYPES = new Map<string, number>([
    ["number", 0x7f],
    ["bigint", 0x7e],
  ]);
  const mapTsType = (t: string): number => {
    const wasmType = TS_WASM_TYPES.get(t);
    if (wasmType === undefined) throw new Error(`Unsupported TS Wasm ABI type: ${t}`);
    return wasmType;
  };
  const socketAbiSrc = await Bun.file(
    new URL("../browser/worker/socket-abi.ts", import.meta.url),
  ).text();
  const socketImportsBody = socketAbiSrc.slice(
    socketAbiSrc.indexOf("export function createRuntimeNetImports"),
  );
  for (const [netName, sig] of RUNTIME_NET_SIGNATURES) {
    const m = socketImportsBody.match(
      new RegExp(`\\n    ${netName}\\s*\\(([\\s\\S]*?)\\)\\s*:\\s*([a-zA-Z]+)\\s*\\{`),
    );
    expect(m, `socket-abi.ts method ${netName}`).not.toBeNull();
    const params = parseTypedParams(m![1]!, mapTsType);
    const results = m![2] === "void" ? [] : [mapTsType(m![2]!)];
    expect(sig, `socket-abi.ts runtime_net.${netName}`).toEqual({ params, results });
  }
  const fullAbiWasm = buildAbiTestWasm({ imports: allImports });
  expect(inspectDefaultLauncherAbi(fullAbiWasm, { allowInjectedFatal: false })).toEqual({
    valid: true,
  });
  const rewritten = rewriteInterrupts(fullAbiWasm);
  expect(inspectDefaultLauncherAbi(rewritten, { allowInjectedFatal: true })).toEqual({
    valid: true,
  });
  const compiled = new WebAssembly.Module(rewritten);
  const fullWasi = new Wasi({
    fs,
    preopens: { "/": "/" },
    args: [],
    env: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    namespaces: {
      runtime_proc: mergedProc as WebAssembly.ModuleImports,
      runtime_net: netImports as WebAssembly.ModuleImports,
    },
  });
  cleanups.push(() => fullWasi.descriptors.dispose());
  installLibcProfile(fullWasi);
  const instance = new WebAssembly.Instance(compiled, fullWasi.imports(compiled));
  expect(instance).toBeInstanceOf(WebAssembly.Instance);

  // Rewriter and precommit validator share the exact same RUNTIME_PROC_SIGNATURES table and both
  // reject wrong arity, wrong param type (i32 vs i64), and wrong result type.
  const wrongProcArity = buildAbiTestWasm({
    imports: [{ mod: "runtime_proc", name: "getpid", params: [0x7f], results: [0x7f] }],
  });
  const wrongProcType = buildAbiTestWasm({
    imports: [
      {
        mod: "runtime_proc",
        name: "fd_reopen",
        params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f],
        results: [0x7f],
      },
    ],
  });
  const wrongProcResult = buildAbiTestWasm({
    imports: [{ mod: "runtime_proc", name: "getpid", params: [], results: [] }],
  });
  for (const bad of [wrongProcArity, wrongProcType, wrongProcResult]) {
    expect(inspectDefaultLauncherAbi(bad, { allowInjectedFatal: false }).valid).toBe(false);
    expect(() => rewriteInterrupts(bad)).toThrow(WebAssembly.CompileError);
  }
});
