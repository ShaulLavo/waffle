import { describe, expect, spyOn, test } from "bun:test";
import {
  MultiTabBackend,
  type MultiTabOpenStorageOptions,
  type MultiTabTestHooks,
} from "../fs/multitab-backend.js";
import {
  BoundedWireBuilder,
  MAX_FRAME_BYTES,
  MAX_PENDING_SETTLEMENTS,
  MAX_STAGED_DOWNLOAD_BYTES,
  aliveLockName,
  attachClaimPrefix,
  isReplayableRead,
  multitabScope,
  storageLockNameFor,
  unsharedBytes,
  validateAndStripDirCookie,
  type BroadcastChannelLike,
  type ControlMessage,
  type LockManagerLike,
  type MultiTabTimings,
} from "../fs/multitab/protocol.js";
import { FileSizeLimitError, SharedFilesystem } from "../browser/shared-fs.js";
import { FilesystemClient } from "../fs/client.js";
import { GuestWatchTable } from "../core/guest-watch.js";
import { FilesystemService, installFilesystemWorker } from "../fs/service.js";
import {
  FilesystemError,
  createFilesystemConnection,
  createProcessFilesystemIdentity,
  packedPathWireDelta,
  revokeFilesystemService,
  unpack,
} from "../fs/protocol.js";
import { decodePathBytes } from "../core/path-bytes.js";
import { readIndexedDBEpochMetadata } from "../fs/indexeddb.js";
import type { PersistenceBatch, PersistedIndex, StorageBackend } from "../fs/storage.js";
import { NetHost } from "../browser/net/host.js";
import { createRing } from "../browser/net/ring.js";
import { createNotificationBridge } from "../browser/notification-relay.js";
import { NotificationWaitScope } from "../browser/notification-wait.js";
import { WATCH_OFFSET } from "../fs/storage/storage-geometry.js";

// =============================================================================
// Deterministic In-Memory Harness: Web Locks Broker, BroadcastHub, MockStorage
// =============================================================================

interface MockLockRecord {
  readonly id: number;
  readonly name: string;
  readonly mode: LockMode;
  readonly clientId: string;
  readonly release: () => void;
  aborted: boolean;
}

interface MockPendingRequest {
  readonly name: string;
  readonly mode: LockMode;
  readonly clientId: string;
  readonly signal?: AbortSignal;
  readonly grant: () => void;
  readonly reject: (err: unknown) => void;
}

class MockLockBroker {
  private nextId = 1;
  private held = new Map<string, MockLockRecord[]>();
  private pending = new Map<string, MockPendingRequest[]>();
  /** Optional transient visibility hook (keeps a lock visible in query() for N queries after release). */
  transientVisible = new Map<string, { clientId: string; remainingQueries: number }>();

  forClient(clientId: string): LockManagerLike {
    const getHeld = () => this.held;
    const getPending = () => this.pending;
    const getTransient = () => this.transientVisible;
    const nextLockId = () => this.nextId++;
    const pumpLock = (lockName: string) => this.pump(lockName);
    return {
      query(): Promise<LockManagerSnapshot> {
        const heldList: LockInfo[] = [];
        for (const list of getHeld().values()) {
          for (const rec of list) {
            heldList.push({ name: rec.name, mode: rec.mode, clientId: rec.clientId });
          }
        }
        for (const [name, entry] of Array.from(getTransient())) {
          if (entry.remainingQueries > 0) {
            entry.remainingQueries--;
            heldList.push({ name, mode: "exclusive", clientId: entry.clientId });
          } else {
            getTransient().delete(name);
          }
        }
        const pendingList: LockInfo[] = [];
        for (const list of getPending().values()) {
          for (const req of list) {
            pendingList.push({ name: req.name, mode: req.mode, clientId: req.clientId });
          }
        }
        return Promise.resolve({ held: heldList, pending: pendingList });
      },
      request<T>(
        name: string,
        optionsOrCallback: LockOptions | ((lock: Lock | null) => T | Promise<T>),
        maybeCallback?: (lock: Lock | null) => T | Promise<T>,
      ): Promise<T> {
        const options: LockOptions =
          typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
        const callback =
          typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
        const mode: LockMode = options.mode ?? "exclusive";

        if (options.signal?.aborted) {
          return Promise.reject(new DOMException("aborted", "AbortError"));
        }

        const canGrant = (): boolean => {
          const current = getHeld().get(name) ?? [];
          if (!current.length) return true;
          if (mode === "shared") return current.every((l) => l.mode === "shared");
          return false;
        };

        const runGranted = (): Promise<T> => {
          const id = nextLockId();
          const list = getHeld().get(name) ?? [];
          const rec: MockLockRecord = {
            id,
            name,
            mode,
            clientId,
            aborted: false,
            release() {
              const cur = getHeld().get(name);
              if (!cur) return;
              const idx = cur.indexOf(rec);
              if (idx >= 0) cur.splice(idx, 1);
              if (!cur.length) getHeld().delete(name);
              pumpLock(name);
            },
          };
          list.push(rec);
          getHeld().set(name, list);
          return Promise.resolve()
            .then(() => callback({ name, mode }))
            .finally(() => {
              rec.release();
            });
        };

        if (options.steal) {
          const prev = getHeld().get(name) ?? [];
          for (const rec of prev) rec.aborted = true;
          getHeld().delete(name);
          return runGranted();
        }

        if (options.ifAvailable) {
          if (!canGrant()) return Promise.resolve(callback(null));
          return runGranted();
        }

        if (canGrant() && !(getPending().get(name)?.length ?? 0)) {
          return runGranted();
        }

        return new Promise<T>((resolve, reject) => {
          const queue = getPending().get(name) ?? [];
          const onAbort = () => {
            const idx = queue.indexOf(req);
            if (idx >= 0) queue.splice(idx, 1);
            if (!queue.length) getPending().delete(name);
            reject(new DOMException("aborted", "AbortError"));
          };
          const req: MockPendingRequest = {
            name,
            mode,
            clientId,
            signal: options.signal,
            grant() {
              options.signal?.removeEventListener("abort", onAbort);
              runGranted().then(resolve, reject);
            },
            reject(err) {
              options.signal?.removeEventListener("abort", onAbort);
              reject(err);
            },
          };
          queue.push(req);
          getPending().set(name, queue);
          options.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
  }

  private pump(name: string): void {
    const queue = this.pending.get(name);
    if (!queue || !queue.length) return;
    while (queue.length) {
      const next = queue[0]!;
      const current = this.held.get(name) ?? [];
      const ok =
        !current.length || (next.mode === "shared" && current.every((l) => l.mode === "shared"));
      if (!ok) break;
      queue.shift();
      next.grant();
      if (next.mode === "exclusive") break;
    }
    if (!queue.length) this.pending.delete(name);
  }

  heldNames(): string[] {
    return Array.from(this.held.keys());
  }

  hasLock(name: string, clientId?: string): boolean {
    const list = this.held.get(name) ?? [];
    if (!clientId) return list.length > 0;
    return list.some((l) => l.clientId === clientId);
  }

  /** Simulate abrupt tab crash: release every lock held by clientId immediately! */
  crashClient(clientId: string): void {
    for (const [name, list] of Array.from(this.held)) {
      const remaining = list.filter((l) => l.clientId !== clientId);
      if (remaining.length) this.held.set(name, remaining);
      else this.held.delete(name);
      this.pump(name);
    }
  }
}

class MockBroadcastHub {
  private channels = new Map<string, Set<MockChannel>>();
  /** Optional interceptor: return false to drop a message. */
  interceptor?: (channelName: string, sender: MockChannel, message: unknown) => boolean | void;

  create(name: string, ownerTag = ""): BroadcastChannelLike {
    const ch = new MockChannel(this, name, ownerTag);
    let set = this.channels.get(name);
    if (!set) {
      set = new Set();
      this.channels.set(name, set);
    }
    set.add(ch);
    return ch;
  }

  deliver(sender: MockChannel, name: string, message: unknown): void {
    if (this.interceptor?.(name, sender, message) === false) return;
    const peers = this.channels.get(name);
    if (!peers) return;
    // Clone payload via structuredClone to validate unshared ArrayBuffer discipline (SAB would fail if not cloned carefully, and we assert no SharedArrayBuffer!)
    assertNoSharedArrayBuffer(message);
    const cloned = structuredClone(message);
    for (const peer of Array.from(peers)) {
      if (peer === sender || peer.closed) continue;
      // Preserve FIFO per sender via microtask queue
      queueMicrotask(() => {
        if (peer.closed) return;
        peer.onmessage?.({ data: structuredClone(cloned) } as MessageEvent);
      });
    }
  }

  remove(ch: MockChannel): void {
    const set = this.channels.get(ch.name);
    set?.delete(ch);
    if (set && !set.size) this.channels.delete(ch.name);
  }

  /** Simulate abrupt tab crash: sever all BroadcastChannels owned by ownerTag! */
  killOwner(ownerTag: string): void {
    for (const set of Array.from(this.channels.values())) {
      for (const ch of Array.from(set)) {
        if (ch.ownerTag === ownerTag) ch.close();
      }
    }
  }
}

function assertNoSharedArrayBuffer(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (value instanceof SharedArrayBuffer) {
    throw new TypeError("BroadcastChannel payload must not contain SharedArrayBuffer");
  }
  if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof SharedArrayBuffer) {
      throw new TypeError("BroadcastChannel Uint8Array view must not back onto SharedArrayBuffer");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoSharedArrayBuffer(item);
    return;
  }
  for (const v of Object.values(value)) assertNoSharedArrayBuffer(v);
}

class MockChannel implements BroadcastChannelLike {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  closed = false;
  constructor(
    private readonly hub: MockBroadcastHub,
    readonly name: string,
    readonly ownerTag: string,
  ) {}
  postMessage(message: unknown): void {
    if (this.closed) throw new DOMException("Channel is closed", "InvalidStateError");
    this.hub.deliver(this, this.name, message);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.hub.remove(this);
  }
}

class MockSharedStore {
  index: PersistedIndex | undefined = undefined;
  identityReservation?: { workspace: string; era: bigint };
  payloads = new Map<string, Uint8Array>();
  epoch = 0;
  lastExclusiveEpoch = 0;
  readCount = 0;
  persistCount = 0;
  flushFault?: { failOnce?: unknown; terminal?: unknown; terminalOnClose?: unknown };
  readFault?: { terminal?: unknown };
  beforeRead?: (key: string) => Promise<void> | void;
  beforePersist?: (batch: PersistenceBatch) => Promise<void> | void;

  createOpener(broker: MockLockBroker, clientId: string, impl: "indexeddb" | "opfs-memory") {
    const locks = broker.forClient(clientId);
    return async (
      _impl: "indexeddb" | "opfs-memory",
      name: string,
      opts: MultiTabOpenStorageOptions,
    ): Promise<StorageBackend> => this.openMockStorage(locks, impl, name, opts);
  }

  private async openMockStorage(
    locks: LockManagerLike,
    impl: "indexeddb" | "opfs-memory",
    name: string,
    opts: MultiTabOpenStorageOptions,
  ): Promise<StorageBackend> {
    const lockName = storageLockNameFor(impl, name);
    const releaseGate = Promise.withResolvers<void>();
    let lockDone: Promise<void> | undefined;
    let acquired = false;

    const acquireExclusive = (lockOpts: LockOptions) =>
      new Promise<boolean>((resolve, reject) => {
        lockDone = locks
          .request(lockName, lockOpts, (lock) => {
            if (!lock) {
              resolve(false);
              return;
            }
            acquired = true;
            resolve(true);
            return releaseGate.promise;
          })
          .catch((err) => {
            reject(err);
            return undefined;
          }) as Promise<void>;
      });

    if (impl === "indexeddb") {
      if (opts.whenBusy === "ifAvailable") {
        const granted = await acquireExclusive({ mode: "exclusive", ifAvailable: true });
        if (!granted) {
          const busy = new Error("storage busy");
          busy.name = "IndexedDBStorageBusyError";
          throw busy;
        }
      } else if (opts.whenBusy === "takeover") {
        if (opts.verifyStealTarget && !opts.verifyStealTarget(await locks.query())) {
          const err = new Error("steal target mismatch");
          err.name = "StealTargetMismatchError";
          throw err;
        }
        if (opts.expectedEpoch !== undefined && opts.expectedEpoch !== this.epoch) {
          const err = new Error("expected epoch mismatch");
          err.name = "ExpectedEpochMismatchError";
          throw err;
        }
        await acquireExclusive({ mode: "exclusive", steal: true });
      } else {
        await acquireExclusive({ mode: "exclusive", signal: opts.signal });
      }
      this.epoch++;
      if (opts.epochOwner !== "attach") {
        this.lastExclusiveEpoch = this.epoch;
      }
    } else {
      const snap = await locks.query();
      if (snap.held?.some((l) => l.name === lockName)) opts.onWaiting?.();
      await acquireExclusive({ mode: "exclusive", signal: opts.signal });
    }

    const myEpoch = this.epoch;
    let closed = false;
    let terminalReason: { value: unknown } | undefined;
    let terminalListener: ((reason: unknown) => void) | undefined;

    const triggerTerminal = (reason: unknown) => {
      if (terminalReason) return;
      terminalReason = { value: reason };
      terminalListener?.(reason);
    };

    const readPayload = async (key: string): Promise<Uint8Array> => {
      if (terminalReason) throw terminalReason.value;
      if (this.readFault && "terminal" in this.readFault) {
        const r = this.readFault.terminal;
        this.readFault = undefined;
        triggerTerminal(r);
        throw r;
      }
      await this.beforeRead?.(key);
      this.readCount++;
      const data = this.payloads.get(key);
      if (!data) throw new FilesystemError(44, `missing payload ${key}`);
      return data.slice();
    };

    const storage: StorageBackend & {
      readonly currentEpoch: number;
      readonly lastExclusiveEpoch: number;
      verifyEpoch(): Promise<boolean>;
    } = {
      currentEpoch: myEpoch,
      lastExclusiveEpoch: this.lastExclusiveEpoch,
      verifyEpoch: (): Promise<boolean> =>
        Promise.resolve(!closed && !terminalReason && this.epoch === myEpoch),
      load: async (): Promise<PersistedIndex | undefined> => {
        if (terminalReason) throw terminalReason.value;
        if (!this.index) return undefined;
        return structuredClone(this.index);
      },
      readRange: async (
        key: string,
        range: { offset: number; length: number; signal?: AbortSignal },
      ): Promise<Uint8Array> => {
        const all = await readPayload(key);
        return all.slice(range.offset, range.offset + range.length);
      },
      retainPayload: () => ({ release() {} }),
      checkPayload: (key: string) => {
        if (!this.payloads.has(key)) throw new FilesystemError(44, `missing payload ${key}`);
      },
      read: readPayload,
      persist: async (batch: PersistenceBatch): Promise<void> => {
        if (terminalReason) throw terminalReason.value;
        if (impl === "indexeddb" && this.epoch !== myEpoch) {
          opts.onOwnershipLost?.();
          throw new FilesystemError(11, "epoch fenced");
        }
        await this.beforePersist?.(batch);
        if (this.flushFault && "terminal" in this.flushFault) {
          const r = this.flushFault.terminal;
          this.flushFault = undefined;
          triggerTerminal(r);
          throw r;
        }
        if (this.flushFault && "failOnce" in this.flushFault) {
          const r = this.flushFault.failOnce;
          this.flushFault = undefined;
          throw r;
        }
        this.persistCount++;
        for (const [k, v] of batch.data) this.payloads.set(k, v.slice());
        const nodes = new Map((this.index?.nodes ?? []).map((n) => [n.ino, n]));
        for (const ino of batch.removes) nodes.delete(ino);
        for (const node of batch.upserts) nodes.set(node.ino, structuredClone(node));
        this.index = {
          version: 1,
          generation: batch.generation,
          root: batch.root,
          nodes: Array.from(nodes.values()),
        };
      },
      flush: async (): Promise<void> => {
        if (terminalReason) throw terminalReason.value;
        if (this.flushFault && "terminal" in this.flushFault) {
          const r = this.flushFault.terminal;
          this.flushFault = undefined;
          triggerTerminal(r);
          throw r;
        }
        if (this.flushFault && "failOnce" in this.flushFault) {
          const r = this.flushFault.failOnce;
          this.flushFault = undefined;
          throw r;
        }
      },
      reserveIdentity: async (workspace?: string): Promise<{ workspace: string; era: bigint }> => {
        const prev = this.identityReservation;
        const next = {
          workspace: prev?.workspace ?? workspace ?? crypto.randomUUID(),
          era: (prev?.era ?? 0n) + 1n,
        };
        this.identityReservation = next;
        return next;
      },
      isTerminallyFailed: (): boolean => terminalReason !== undefined,
      terminalFailureReason: (): unknown => terminalReason?.value,
      setTerminalFailureListener: (listener: (reason: unknown) => void): void => {
        terminalListener = listener;
      },
      close: async (): Promise<void> => {
        if (terminalReason) throw terminalReason.value;
        if (this.flushFault && "terminalOnClose" in this.flushFault) {
          const r = this.flushFault.terminalOnClose;
          this.flushFault = undefined;
          triggerTerminal(r);
          throw r;
        }
        if (closed) return;
        closed = true;
        if (acquired) {
          releaseGate.resolve();
          await lockDone?.catch(() => {});
        }
      },
    };
    return storage;
  }
}

const FAST_TIMINGS: Partial<MultiTabTimings> = {
  leaseDurationMs: 250,
  leaseRenewMs: 60,
  leaseClockSafetyMs: 40,
  heartbeatIntervalMs: 80,
  heartbeatTimeoutMs: 280,
  confirmGraceMs: 60,
  attachRetryMs: 40,
  waitPollMs: 30,
  recoverTimeoutMs: 300,
  drainGraceMs: 40,
  attachIdleTimeoutMs: 900,
};

interface TestTab {
  readonly clientId: string;
  readonly backend: MultiTabBackend;
  readonly service: FilesystemService;
  readonly client: FilesystemClient;
  readonly connection: ReturnType<typeof createFilesystemConnection>;
  readonly states: string[];
  readonly fatals: { error: unknown; released: boolean }[];
  ownershipLostCount: number;
  close(): Promise<void>;
}

async function openTab(
  broker: MockLockBroker,
  hub: MockBroadcastHub,
  store: MockSharedStore,
  options: {
    clientId: string;
    name: string;
    implementation?: "indexeddb" | "opfs-memory";
    timings?: Partial<MultiTabTimings>;
    hooks?: MultiTabTestHooks;
    signal?: AbortSignal;
  },
): Promise<TestTab> {
  const impl = options.implementation ?? "indexeddb";
  const connection = createFilesystemConnection();
  const states: string[] = [];
  const fatals: { error: unknown; released: boolean }[] = [];
  let ownershipLostCount = 0;

  const backend = await MultiTabBackend.open({
    implementation: impl,
    name: options.name,
    sharedRoot: {
      shared: connection.server.shared,
      maxBytes: connection.server.maxBytes,
      segments: connection.server.segments,
    },
    locks: broker.forClient(options.clientId),
    createChannel: (chName) => hub.create(chName, options.clientId),
    openStorage: store.createOpener(broker, options.clientId, impl),
    readEpochMetadata: async () => ({
      epoch: store.epoch,
      lastExclusiveEpoch: store.lastExclusiveEpoch,
    }),
    timings: { ...FAST_TIMINGS, ...options.timings },
    hooks: options.hooks,
    signal: options.signal,
    onState: (s) => states.push(s),
    onOwnershipLost: () => {
      ownershipLostCount++;
    },
    onFatalError: (error, released) => {
      fatals.push({ error, released });
    },
  });

  const service = new FilesystemService(backend);
  service.connect(connection.server);
  const client = new FilesystemClient(connection.client);

  return {
    clientId: options.clientId,
    backend,
    service,
    client,
    connection,
    states,
    fatals,
    get ownershipLostCount() {
      return ownershipLostCount;
    },
    async close() {
      client.dispose();
      await service.shutdown().catch(() => {});
      connection.client.port.close();
      connection.server.port.close();
    },
  };
}

/** A Host tab over a flushed `/cold.txt` whose first storage read waits for `releaseRead`, with
 * an 80 ms lease and no background renewal. */
async function openColdLeaseHost(label: string, hooks?: MultiTabTestHooks) {
  const broker = new MockLockBroker();
  const hub = new MockBroadcastHub();
  const store = new MockSharedStore();
  const name = `ws-lease-${label}-${crypto.randomUUID()}`;

  const seed = await openTab(broker, hub, store, { clientId: "seed", name });
  await seed.client.asyncCall(
    "writeFile",
    ["/cold.txt", false, false],
    new TextEncoder().encode("secret-cold"),
  );
  await seed.client.asyncCall("flush", []);
  await seed.close();

  const readEntered = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  store.beforeRead = async () => {
    readEntered.resolve();
    await releaseRead.promise;
  };

  const tabA = await openTab(broker, hub, store, {
    clientId: "tab-A",
    name,
    timings: { leaseDurationMs: 80, leaseRenewMs: 5000 },
    hooks,
  });
  const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
  const resolved = await tabA.client.asyncCall("resolve", [rootA, "cold.txt", true]);
  return {
    broker,
    hub,
    store,
    name,
    tabA,
    readEntered,
    releaseRead,
    node: resolved.node as number,
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test.each(["mint", "publish", "send", "receive"])(
  "guarded peer lookup unwinds %s failure while its session remains open",
  async (failure) => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = "guarded-lookup-" + crypto.randomUUID();
    let failPublish = false;
    const host = await openTab(broker, hub, store, {
      name,
      clientId: "host",
      hooks: {
        beforeHostReplyPublish(op) {
          if (failPublish && op === "resolve") {
            failPublish = false;
            throw new Error("guarded publication failure");
          }
        },
      },
    });
    const peer = await openTab(broker, hub, store, { name, clientId: "peer" });
    let restore: (() => void) | undefined;
    try {
      await host.client.asyncCall("mkdirp", ["/dir"]);
      await host.client.asyncCall("writeFile", ["/dir/input"], new Uint8Array([4]));
      const root = await peer.client.asyncCall("preopen", ["/"]);
      const owner = host.backend as unknown as {
        hostPeers: Map<string, { pins: Map<number, number> }>;
      };
      const session = Array.from(owner.hostPeers.values())[0]!;
      expect(session).toBeDefined();
      const pins = session.pins.size;
      const handles = peer.backend.resources().multitabLocalHandles;
      if (failure === "mint" || failure === "receive") {
        const target = (failure === "mint" ? host : peer).backend as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        >;
        const method = failure === "mint" ? "mintHostPeerPin" : "ensureLocalHandle";
        const original = target[method]!.bind(target);
        let calls = 0;
        const spy = spyOn(target, method).mockImplementation((...args) => {
          if (++calls === 2) throw new FilesystemError(29, "guarded second mapping failure");
          return original(...args);
        });
        restore = () => spy.mockRestore();
      }
      if (failure === "publish") failPublish = true;
      if (failure === "send") {
        hub.interceptor = (_name, sender, value) => {
          const frame = value as { kind?: string; value?: { kind?: string } };
          if (sender.ownerTag === "host" && frame.kind === "res" && frame.value?.kind === "inode")
            throw new Error("guarded send failure");
        };
      }

      const guarded = async () =>
        peer.backend.execute(
          "resolve",
          [root, "dir/input", true, { expectedAlias: null, machineId: false }],
          new Uint8Array(),
        );
      await expect(guarded()).rejects.toMatchObject({ errno: 29 });
      await waitUntil(() => session.pins.size === pins, 3000, "guarded pins rollback");
      expect(peer.backend.resources().multitabLocalHandles).toBe(handles);
      expect(Array.from(owner.hostPeers.values())).toContain(session);
      hub.interceptor = undefined;
      expect(
        await peer.client.asyncCall("resolve", [
          root,
          "dev/fd/7",
          true,
          { expectedAlias: 7, machineId: false },
        ]),
      ).toEqual({ kind: "alias", logical: 7 });
      const opened = await peer.client.asyncCall("resolve", [
        root,
        "dir/input",
        true,
        { expectedAlias: null, machineId: false },
      ]);
      expect(opened).toMatchObject({ kind: "inode", name: "input", node: expect.any(Number) });
    } finally {
      restore?.();
      hub.interceptor = undefined;
      await peer.close();
      await host.close();
    }
  },
);

test.each(["host", "peer"])("guarded %s lookup retains the inode before mapping", async (role) => {
  const broker = new MockLockBroker();
  const hub = new MockBroadcastHub();
  const store = new MockSharedStore();
  const name = "guarded-unlink-" + crypto.randomUUID();
  const host = await openTab(broker, hub, store, { name, clientId: "host" });
  const peer =
    role === "peer" ? await openTab(broker, hub, store, { name, clientId: "peer" }) : host;
  try {
    await host.client.asyncCall("writeFile", ["/input"], new Uint8Array([19]));
    const root = await peer.client.asyncCall("preopen", ["/"]);
    const target = host.backend as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const method = role === "peer" ? "executeHostPeerGeneralLoop" : "executeLocalHostGeneral";
    const original = target[method]!.bind(target);
    const spy = spyOn(target, method).mockImplementation(async (...args) => {
      const resolved = await original(...args);
      spy.mockRestore();
      await host.client.asyncCall("remove", ["/input"]);
      return resolved;
    });
    try {
      const options = { expectedAlias: null, machineId: false };
      const resolved = await peer.backend.execute(
        "resolve",
        [root, "input", true, options],
        new Uint8Array(),
      );
      const { node } = resolved as { node: number };
      expect((resolved as { kind: string }).kind).toBe("inode");
      expect(typeof node).toBe("number");
      try {
        peer.backend.retain(node);
      } finally {
        peer.backend.settleResult("resolve", resolved);
      }
      try {
        expect(await peer.backend.execute("read", [node, 1, 0], new Uint8Array())).toEqual(
          new Uint8Array([19]),
        );
      } finally {
        peer.backend.release(node);
      }
    } finally {
      spy.mockRestore();
    }
  } finally {
    if (peer !== host) await peer.close();
    await host.close();
  }
});

// =============================================================================
// 1. Protocol Helpers, Cookies, Replay Classification, & Bounded Wire Builder
// =============================================================================

describe("multitab protocol primitives", () => {
  test("unsharedBytes copies SharedArrayBuffer views into plain ArrayBuffer", () => {
    const sab = new SharedArrayBuffer(16);
    const view = new Uint8Array(sab, 4, 6);
    view.set([1, 2, 3, 4, 5, 6]);
    const copy = unsharedBytes(view);
    expect(copy.buffer instanceof ArrayBuffer).toBe(true);
    expect(Array.from(copy)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("directory cookie validation, low-48-bit stripping, and stale tag EBADF", () => {
    expect(validateAndStripDirCookie(0n, 1n)).toBe(0n);
    expect(validateAndStripDirCookie(1n, 5n)).toBe(1n);
    expect(validateAndStripDirCookie(2n, 5n)).toBe(2n);
    const tagged = (7n << 48n) | 42n;
    expect(validateAndStripDirCookie(tagged, 7n)).toBe(42n);
    expect(() => validateAndStripDirCookie(tagged, 8n)).toThrow(FilesystemError);
    try {
      validateAndStripDirCookie(tagged, 8n);
    } catch (err) {
      expect((err as FilesystemError).errno).toBe(8);
    }
  });

  test("replay classification refuses mutations (including preopen) and tagged readdirPage cookies", () => {
    expect(isReplayableRead("readFile", ["/a"])).toBe(true);
    expect(isReplayableRead("stat", [1])).toBe(true);
    expect(isReplayableRead("readdirPage", [1, 0n, 4096])).toBe(true);
    expect(isReplayableRead("readdirPage", [1, 2n, 4096])).toBe(true);
    expect(isReplayableRead("readdirPage", [1, (1n << 48n) | 3n, 4096])).toBe(false);
    expect(isReplayableRead("preopen", ["/"])).toBe(false);
    expect(isReplayableRead("writeFile", ["/a", false, false])).toBe(false);
    expect(isReplayableRead("create", [{}])).toBe(false);
  });

  test("BoundedWireBuilder enforces actual escape-heavy UTF-8 wire bytes with EFBIG & EAGAIN", () => {
    let used = 0;
    const hardCap = 256 * 1024;
    const escapeHeavy = "\u0001".repeat(50_000); // 50 KB raw UTF-8 -> 300 KB JSON escaped (\u0001)!
    const builder = new BoundedWireBuilder(
      hardCap,
      (delta) => {
        used += delta;
        return true;
      },
      (all) => {
        used -= all;
      },
    );
    expect(() => builder.appendPacked(escapeHeavy)).toThrow(FilesystemError);
    expect(used).toBe(0);

    // Transient budget refusal -> EAGAIN (6) and full release
    let budgetUsed = 0;
    const builder2 = new BoundedWireBuilder(
      MAX_STAGED_DOWNLOAD_BYTES,
      (delta) => {
        if (budgetUsed + delta > 64 * 1024) return false;
        budgetUsed += delta;
        return true;
      },
      (all) => {
        budgetUsed -= all;
      },
    );
    try {
      builder2.appendPacked("x".repeat(100_000));
      throw new Error("expected EAGAIN");
    } catch (err) {
      expect((err as FilesystemError).errno).toBe(6);
    }
    expect(budgetUsed).toBe(0);
  });

  test("BoundedWireBuilder frames raw-byte fragments as one top-level binary payload", () => {
    const rawA = decodePathBytes(Uint8Array.of(0x80, 0x61));
    const rawB = decodePathBytes(Uint8Array.of(0x81, 0x62));
    let used = 0;
    const builder = new BoundedWireBuilder(
      MAX_STAGED_DOWNLOAD_BYTES,
      (delta) => {
        used += delta;
        return true;
      },
      (all) => {
        used -= all;
      },
    );
    builder.appendText("[");
    builder.appendPacked({ name: rawA, kind: "file", ino: 2 });
    builder.appendText(",");
    builder.appendPacked({ name: rawB, kind: "symlink", ino: 3, target: `/${rawA}` });
    builder.appendText("]");
    const { bytes, reservedBytes } = builder.finish();
    expect(bytes[0]).toBe(0);
    expect(reservedBytes).toBe(used);
    expect(unpack(bytes)).toEqual([
      { name: rawA, kind: "file", ino: 2 },
      { name: rawB, kind: "symlink", ino: 3, target: `/${rawA}` },
    ]);

    // Verify listFiles wire-size pre-charging matches BoundedWireBuilder byte-for-byte.
    const paths = [`/${rawA}`, "/plain.txt", `/${rawB}`];
    let predicted = 2;
    let rawCount = 0;
    const listBuilder = new BoundedWireBuilder(
      MAX_STAGED_DOWNLOAD_BYTES,
      () => true,
      () => {},
    );
    listBuilder.appendText("[");
    for (let i = 0; i < paths.length; i++) {
      if (i > 0) listBuilder.appendText(",");
      const delta = packedPathWireDelta(paths[i]!, rawCount);
      rawCount += delta.rawAdded;
      predicted += delta.bytes + (i > 0 ? 1 : 0);
      listBuilder.appendPacked(paths[i]!);
    }
    listBuilder.appendText("]");
    const built = listBuilder.finish().bytes;
    expect(built.byteLength).toBe(predicted);
    expect(unpack(built)).toEqual(paths);
  });
});

// =============================================================================
// 2. Multi-Tab Live R/W, Chunking, Client NO_DIRECT_IO, & Watch Propagation
// =============================================================================

describe("multitab 2-tab & 3-tab live operations", () => {
  test("2 tabs share live R/W, chunked >1 MiB upload/download, readdirPage continuation, and NO_DIRECT_IO", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      expect(tabA.backend.currentRole).toBe("host");
      expect(tabB.backend.currentRole).toBe("peer");
      expect(tabA.client.shared.isDirectDisabled()).toBe(true);
      expect(tabB.client.shared.isDirectDisabled()).toBe(true);
      expect(tabA.client.shared.isClientCacheDisabled()).toBe(true);
      expect(tabB.client.shared.isClientCacheDisabled()).toBe(true);

      // Host writes, Peer reads live without flush!
      await tabA.client.asyncCall(
        "writeFile",
        ["/hello.txt", false, false],
        new TextEncoder().encode("from-A"),
      );
      const fromB: Uint8Array = await tabB.client.asyncCall("readFile", ["/hello.txt"]);
      expect(new TextDecoder().decode(fromB)).toBe("from-A");

      // Peer writes > 1 MiB chunked payload (1.5 MiB), Host reads!
      const big = new Uint8Array(Math.floor(1.5 * MAX_FRAME_BYTES));
      for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) & 0xff;
      await tabB.client.asyncCall("writeFile", ["/big.bin", false, false], big);
      const bigOnA: Uint8Array = await tabA.client.asyncCall("readFile", ["/big.bin"]);
      expect(bigOnA.byteLength).toBe(big.byteLength);
      expect(bigOnA[4096]).toBe(1);
      // Peer reads > 1 MiB chunked download back!
      const bigOnB: Uint8Array = await tabB.client.asyncCall("readFile", ["/big.bin"]);
      expect(bigOnB.byteLength).toBe(big.byteLength);
      expect(bigOnB[8192]).toBe(2);

      // Conditional remove with > 1 MiB ifContent chunked upload!
      const wrongBytes = big.slice();
      wrongBytes[0] = (wrongBytes[0] ?? 0) ^ 1;
      expect(await tabB.client.asyncCall("remove", ["/big.bin", true], wrongBytes)).toBe(false);
      expect(await tabB.client.asyncCall("remove", ["/big.bin", true], big)).toBe(true);
      expect(await tabA.client.asyncCall("readFile", ["/big.bin"])).toBeUndefined();

      // Uniform -58 (-ENOTSUP) for direct-memory tryRead/tryWrite/tryAppend & ioReadiness!
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const resolved = await tabB.client.asyncCall("resolve", [rootB, "hello.txt", true]);
      expect(tabB.client.directDisabled).toBe(true);
      expect(tabB.client.tryRead(resolved.node, [new Uint8Array(8)], 0)).toBe(-58);
      expect(tabB.client.tryWrite(resolved.node, [new Uint8Array(8)], 0)).toBe(-58);
      expect(tabB.client.tryAppend(resolved.node, [new Uint8Array(8)])).toBe(-58);
      expect(tabB.client.ioReadiness(resolved.node, false)).toEqual({
        readable: true,
        writable: false,
        hangup: false,
      });

      // Same-session multi-page readdirPage continuation (low 48-bit strip + high 16-bit tag!)
      for (let i = 0; i < 6; i++) {
        await tabA.client.asyncCall("writeFile", [`/f${i}.txt`, false, false], new Uint8Array([i]));
      }
      const page1: Uint8Array = await tabB.client.asyncCall("readdirPage", [rootB, 0n, 96]);
      expect(page1.byteLength).toBeGreaterThan(24);
      const view1 = new DataView(page1.buffer, page1.byteOffset, page1.byteLength);
      // Walk entries in page1 to extract last complete entry's cookie
      let off = 0;
      let lastCookie = 0n;
      while (off + 24 <= page1.byteLength) {
        const nextCookie = view1.getBigUint64(off, true);
        const nameLen = view1.getUint32(off + 16, true);
        if (off + 24 + nameLen > page1.byteLength) break;
        lastCookie = nextCookie;
        off += 24 + nameLen;
      }
      expect(lastCookie).toBeGreaterThan(0n);
      const page2: Uint8Array = await tabB.client.asyncCall("readdirPage", [
        rootB,
        lastCookie,
        4096,
      ]);
      expect(page2.byteLength).toBeGreaterThan(0);

      // Stale tagged cookie from another epoch fails with EBADF (8)!
      const badTagged = (99n << 48n) | 3n;
      let staleErr: unknown;
      try {
        await tabB.client.asyncCall("readdirPage", [rootB, badTagged, 4096]);
      } catch (err) {
        staleErr = err;
      }
      expect(staleErr).toMatchObject({ errno: 8 });
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("cross-tab fs.watch propagates events and supports immediate guest drain (remote: true)", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-watch-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const watchId: number = await tabB.client.asyncCall("watchOpen", [rootB, true]);

      // Write on Host A -> Peer B drains watch immediately!
      await tabA.client.asyncCall(
        "writeFile",
        ["/watched.txt", false, false],
        new TextEncoder().encode("hi"),
      );
      const batch = await tabB.client.asyncCall("watchRead", [watchId]);
      expect(batch.kind).toBe("events");
      expect(batch.events.some((e: { name: string | null }) => e.name === "watched.txt")).toBe(
        true,
      );

      const hostClosed = Promise.withResolvers<void>();
      hub.interceptor = (_channel, _sender, message) => {
        if (!message || typeof message !== "object" || Reflect.get(message, "kind") !== "settled")
          return;
        const closes: unknown = Reflect.get(message, "watchCloses");
        if (!Array.isArray(closes) || !closes.length) return;
        hostClosed.resolve();
        return false;
      };
      let acknowledged = false;
      const closing = tabB.client.asyncCall("watchClose", [watchId]).then(() => {
        acknowledged = true;
      });
      await hostClosed.promise;
      expect(acknowledged).toBe(false);
      hub.interceptor = undefined;
      await closing;
      expect(tabA.backend.resources().multitabHostPeers).toBe(1);
    } finally {
      hub.interceptor = undefined;
      await tabB.close();
      await tabA.close();
    }
  });

  test("pre-preparation & mid-hydration readFile identity replacement refuses >32 MiB with 0 bytes hydrated", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-readfile-${crypto.randomUUID()}`;

    // Pre-populate store with a small cold file /p and a huge >32 MiB cold file /huge
    const preTab = await openTab(broker, hub, store, { clientId: "seed", name });
    await preTab.client.asyncCall("writeFile", ["/p", false, false], new Uint8Array([1, 2, 3]));
    await preTab.client.asyncCall("writeFile", ["/huge", false, false], new Uint8Array([9]));
    await preTab.client.asyncCall("flush", []);
    await preTab.close();
    // Inflate /huge's persisted metadata size to > 32 MiB without needing 33 MiB of RAM!
    const hugeNode = store.index!.nodes.find((n) => n.kind === "file" && n.size === 1)!;
    (hugeNode as { size: number }).size = MAX_STAGED_DOWNLOAD_BYTES + 1024;
    store.readCount = 0;

    let swapBeforeHydrate = false;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      hooks: {
        async beforeReadFileHydrate(path) {
          if (path === "/p" && !swapBeforeHydrate) {
            swapBeforeHydrate = true;
            // Replace /p with the cold >32 MiB /huge file right before hydration!
            await tabA.client.asyncCall("move", ["/huge", "/p"]);
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      await expect(tabB.client.asyncCall("readFile", ["/p"])).rejects.toMatchObject({ errno: 22 });
      // Zero bytes of the >32 MiB file were ever hydrated from storage!
      expect(store.readCount).toBe(0);
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("S17: attached-tab readFile({ maxBytes }) distinguishes caller limit from 32 MiB transport cap and catches post-hydration growth", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-readfile-maxbytes-${crypto.randomUUID()}`;

    const preTab = await openTab(broker, hub, store, { clientId: "seed", name });
    await preTab.client.asyncCall("writeFile", ["/small", false, false], new Uint8Array([1, 2, 3]));
    await preTab.client.asyncCall(
      "writeFile",
      ["/big", false, false],
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    );
    await preTab.client.asyncCall("writeFile", ["/huge", false, false], new Uint8Array([1]));
    await preTab.client.asyncCall("flush", []);
    await preTab.close();

    // Mark /huge metadata as 33 MiB (exceeds 32 MiB attached-tab download transport cap) without allocating 33 MiB.
    const rootNode = store.index!.nodes.find((node) => node.ino === store.index!.root);
    const hugeIno = rootNode?.children?.find(([entryName]) => entryName === "huge")?.[1];
    const hugeMeta = store.index!.nodes.find((node) => node.ino === hugeIno);
    if (!hugeMeta || hugeMeta.kind !== "file") throw new Error("missing /huge metadata");
    hugeMeta.size = MAX_STAGED_DOWNLOAD_BYTES + 1024 * 1024;
    store.readCount = 0;

    let growAfterPrepare = false;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      hooks: {
        async afterReadFilePrepare(path) {
          if (path === "/small" && growAfterPrepare) {
            growAfterPrepare = false;
            await tabA.client.asyncCall(
              "writeFile",
              ["/small", false, false],
              new Uint8Array([1, 2, 3, 4, 5, 6]),
            );
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    const facadeRead = (path: string, maxBytes?: number) =>
      SharedFilesystem.prototype.readFile.call(
        {
          drain: () => Promise.resolve(),
          request: (operation: string, args: unknown[]) => tabB.client.asyncCall(operation, args),
        } as unknown as SharedFilesystem,
        path,
        maxBytes === undefined ? undefined : { maxBytes },
      );
    try {
      // Cold oversized file rejected before peer hydration with FileSizeLimitError.
      const callerLimitError = await facadeRead("/big", 4).catch((error: unknown) => error);
      expect(callerLimitError).toBeInstanceOf(FileSizeLimitError);
      expect(callerLimitError).toMatchObject({
        code: "EFBIG",
        errno: 22,
        path: "/big",
        maxBytes: 4,
      });
      expect(store.readCount).toBe(0);

      // File exceeding the 32 MiB attached-tab transport cap under a larger caller limit (64 MiB)
      // keeps the transport FilesystemError(22) and is NOT mislabeled as FileSizeLimitError.
      const transportError = await facadeRead("/huge", 64 * 1024 * 1024).catch(
        (error: unknown) => error,
      );
      expect(transportError).toBeInstanceOf(FilesystemError);
      expect(transportError).not.toBeInstanceOf(FileSizeLimitError);
      expect(transportError).toMatchObject({ errno: 22 });
      expect(store.readCount).toBe(0);

      // Same 33 MiB file with a smaller caller limit (4 bytes) reports FileSizeLimitError.
      const hugeCallerError = await facadeRead("/huge", 4).catch((error: unknown) => error);
      expect(hugeCallerError).toBeInstanceOf(FileSizeLimitError);
      expect(hugeCallerError).toMatchObject({
        code: "EFBIG",
        errno: 22,
        path: "/huge",
        maxBytes: 4,
      });
      expect(store.readCount).toBe(0);

      // In-budget file succeeds and returns exact bytes.
      expect(await facadeRead("/small", 3)).toEqual(new Uint8Array([1, 2, 3]));
      expect(store.readCount).toBe(1);

      // Growth after hydration is caught at final copy under shared.mutate with FileSizeLimitError.
      growAfterPrepare = true;
      const growthError = await facadeRead("/small", 4).catch((error: unknown) => error);
      expect(growthError).toBeInstanceOf(FileSizeLimitError);
      expect(growthError).toMatchObject({ code: "EFBIG", errno: 22, path: "/small", maxBytes: 4 });
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });
});

// =============================================================================
// 3. Failover, Lease Expiry, Cooperative OPFS Step-Down, & Terminal Failures
// =============================================================================

describe("multitab failover, cooperative step-down, and terminal storage failure", () => {
  test("graceful Host close promotes Peer with zero lost writes and watch overflow", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-graceful-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const watchId: number = await tabB.client.asyncCall("watchOpen", [rootB, false]);

      // Write on Host A WITHOUT explicit flush, then close A gracefully -> A flushes before stepping down!
      await tabA.client.asyncCall(
        "writeFile",
        ["/survive.txt", false, false],
        new TextEncoder().encode("durable-on-close"),
      );
      await tabA.close();

      await waitUntil(() => tabB.backend.currentRole === "host", 3000, "tabB host promotion");
      const content: Uint8Array = await tabB.client.asyncCall("readFile", ["/survive.txt"]);
      expect(new TextDecoder().decode(content)).toBe("durable-on-close");

      // Watch opened before failover delivers honest overflow!
      const batch = await tabB.client.asyncCall("watchRead", [watchId]);
      expect(batch.kind).toBe("overflow");
    } finally {
      await tabB.close();
      hub.killOwner("tab-A");
      await tabA.close().catch(() => {});
    }
  });

  test("abrupt Host crash promotes Peer immediately (0 ms cutover wait when only shared watchers remain)", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-crash-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/flushed.txt", false, false],
        new TextEncoder().encode("saved"),
      );
      await tabA.client.asyncCall("flush", []);

      // Abrupt crash: kill A's locks AND sever A's channels without close()
      hub.killOwner("tab-A");
      broker.crashClient("tab-A");
      const started = performance.now();
      await waitUntil(() => tabB.backend.currentRole === "host", 3000, "tabB crash promotion");
      expect(performance.now() - started).toBeLessThan(1500);

      const bytes: Uint8Array = await tabB.client.asyncCall("readFile", ["/flushed.txt"]);
      expect(new TextDecoder().decode(bytes)).toBe("saved");
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("recoverable cooperative OPFS flush failure + expired first renewal restores ready & executes retryQueue once", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-opfs-recover-${crypto.randomUUID()}`;

    const flushGate = Promise.withResolvers<void>();
    let renewalCount = 0;
    let delayFirstRestoreCheck = false;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      timings: { leaseDurationMs: 120, leaseRenewMs: 5000 },
      hooks: {
        async beforeCooperativeFlush() {
          await flushGate.promise;
        },
        beforeCooperativeRestoreRenewal(_attemptId, attempt) {
          renewalCount = attempt;
          if (attempt === 1) delayFirstRestoreCheck = true;
        },
        async afterLeaseCheck() {
          if (delayFirstRestoreCheck) {
            delayFirstRestoreCheck = false;
            // Delay AFTER anchored startMono so the first renewal window expires!
            await new Promise((r) => setTimeout(r, 150));
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });

    try {
      // Acknowledge write on A (unflushed in memory!)
      await tabA.client.asyncCall(
        "writeFile",
        ["/ack.txt", false, false],
        new TextEncoder().encode("kept"),
      );

      // Trigger cooperative-step-down on A
      const ctrl = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "probe",
      );
      ctrl.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tabA.backend.attemptId!,
        targetTerm: tabA.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);

      // Wait until A is retiring, then issue a Peer mutation which gets { retry: true }!
      await waitUntil(() => tabA.backend.currentPhase === "retiring", 2000, "A retiring");
      const peerWrite = tabB.client.asyncCall(
        "writeFile",
        ["/peer-retry.txt", false, false],
        new TextEncoder().encode("retried-once"),
      );

      // Let A's lease expire while Step 3 flush is paused, then inject recoverable flush failure!
      await new Promise((r) => setTimeout(r, 150));
      store.flushFault = { failOnce: new Error("transient disk hiccup") };
      flushGate.resolve();
      await peerWrite;

      expect(tabA.backend.currentRole).toBe("host");
      expect(tabA.backend.currentPhase).toBe("ready");
      expect(renewalCount).toBeGreaterThanOrEqual(2);
      // Both the acknowledged unflushed write AND the retried peer write are intact!
      expect(new TextDecoder().decode(await tabB.client.asyncCall("readFile", ["/ack.txt"]))).toBe(
        "kept",
      );
      expect(
        new TextDecoder().decode(await tabA.client.asyncCall("readFile", ["/peer-retry.txt"])),
      ).toBe("retried-once");
      ctrl.close();
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("terminal OPFS flush failure enters host-failed, rejects retryQueue with EIO, resolves watchRead with overflow, and retains attempt locks", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-opfs-term-${crypto.randomUUID()}`;

    const flushGate = Promise.withResolvers<void>();
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeCooperativeFlush() {
          await flushGate.promise;
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });

    try {
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const watchId: number = await tabB.client.asyncCall("watchOpen", [rootB, false]);

      // Trigger cooperative-step-down with a TERMINAL OPFS close error (undefined falsy reason!)
      store.flushFault = { terminal: undefined };
      const ctrl = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "probe",
      );
      ctrl.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tabA.backend.attemptId!,
        targetTerm: tabA.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);

      await waitUntil(() => tabA.backend.currentPhase === "retiring", 2000, "A retiring");
      const peerWrite = tabB.client.asyncCall(
        "writeFile",
        ["/queued.txt", false, false],
        new TextEncoder().encode("nope"),
      );

      // Release flush -> terminal failure!
      flushGate.resolve();

      // Queued Peer mutation rejects with EIO (29), zero replay!
      await expect(peerWrite).rejects.toMatchObject({ errno: 29 });

      // Peer's open watch delivers overflow (never EIO!)
      const batch = await tabB.client.asyncCall("watchRead", [watchId]);
      expect(batch.kind).toBe("overflow");

      // Host A entered terminal failure, retained attempt locks, and reported released: false!
      expect(tabA.backend.isTerminallyFailed).toBe(true);
      expect(tabA.fatals.length).toBe(1);
      expect(tabA.fatals[0]!.released).toBe(false);
      expect(
        broker
          .heldNames()
          .some((n) => n.startsWith(attachClaimPrefix(multitabScope("opfs-memory", name)))),
      ).toBe(true);
      expect(
        broker.hasLock(aliveLockName(multitabScope("opfs-memory", name), tabA.backend.attemptId!)),
      ).toBe(true);

      // Even after beginDispose() + shutdown(), Host A STILL answers discover with host-failed!
      tabA.backend.beginDispose();
      await expect(tabA.service.shutdown()).rejects.toMatchObject({ released: false });

      const probeReplies: ControlMessage[] = [];
      ctrl.onmessage = (e) => probeReplies.push(e.data as ControlMessage);
      ctrl.postMessage({ kind: "discover", fromPeerId: "late-peer" } satisfies ControlMessage);
      const hasHostFailed = () => probeReplies.some((m) => m.kind === "host-failed");
      await waitUntil(hasHostFailed, 1000, "host-failed reply");
      ctrl.close();
    } finally {
      await tabB.close();
      hub.killOwner("tab-A");
      await tabA.close().catch(() => {});
    }
  });

  test("normal-service OPFS handle-eviction terminal failure blocks paused already-admitted RPC from publishing success", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-opfs-evict-${crypto.randomUUID()}`;

    // Seed a cold file
    const seed = await openTab(broker, hub, store, {
      clientId: "seed",
      name,
      implementation: "opfs-memory",
    });
    await seed.client.asyncCall(
      "writeFile",
      ["/cold.txt", false, false],
      new TextEncoder().encode("cold"),
    );
    await seed.client.asyncCall("flush", []);
    await seed.close();

    const publishGate = Promise.withResolvers<void>();
    let pausedWrite = false;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeHostReplyPublish(op) {
          if (op === "writeFile" && !pausedWrite) {
            pausedWrite = true;
            await publishGate.promise;
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });
    try {
      // Peer starts a writeFile which pauses right before reply publication
      const admittedWrite = tabB.client
        .asyncCall("writeFile", ["/paused.txt", false, false], new TextEncoder().encode("p"))
        .then(
          () => ({ ok: true as const }),
          (error) => ({ ok: false as const, error }),
        );
      await waitUntil(() => pausedWrite, 2000, "pausedWrite");

      // Cold read on Host triggers terminal OPFS handle eviction failure!
      store.readFault = { terminal: new Error("eviction close failed") };
      await expect(tabA.client.asyncCall("readFile", ["/cold.txt"])).rejects.toThrow();

      // Release paused reply -> must NOT publish success (must reject with EIO 29)!
      publishGate.resolve();
      const outcome = await admittedWrite;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect((outcome.error as FilesystemError).errno).toBe(29);
      expect(tabA.backend.isTerminallyFailed).toBe(true);
      expect(tabA.fatals[0]?.released).toBe(false);
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("dispose() with checkpoint error and confirmed storage.close() reports released: true", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-ckpt-released-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    await tabA.client.asyncCall(
      "writeFile",
      ["/a.txt", false, false],
      new TextEncoder().encode("1"),
    );
    store.flushFault = { failOnce: new Error("checkpoint failed") };

    const scope = {
      onmessage: null as ((event: MessageEvent<any>) => void) | null,
      messages: [] as any[],
      postMessage(msg: unknown) {
        this.messages.push(msg);
      },
    };
    // Verify backend.close() rejects with released: true and releases all locks!
    let caught: any;
    try {
      await tabA.service.shutdown();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.released).toBe(true);
    expect(broker.heldNames()).toEqual([]);
    tabA.client.dispose();
    tabA.connection.client.port.close();
    tabA.connection.server.port.close();
    void scope;
  });

  test("dispose() with lease ALREADY expired before beginDispose() advertises retiring and flushes acknowledged writes", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-expired-dispose-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      timings: { leaseDurationMs: 80, leaseRenewMs: 5000 }, // disable background renewal so lease expires
    });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/ack.txt", false, false],
        new TextEncoder().encode("must-flush"),
      );
      // Wait past leaseDurationMs so lease is ALREADY expired BEFORE beginDispose()!
      await new Promise((r) => setTimeout(r, 110));
      expect(tabA.backend.isLeaseValid()).toBe(false);

      tabA.backend.beginDispose();

      // Probing Peer MUST receive lease-independent host-status("retiring")!
      const ctrl = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("indexeddb", name)}`,
        "probe",
      );
      const replies: ControlMessage[] = [];
      ctrl.onmessage = (e) => replies.push(e.data as ControlMessage);
      ctrl.postMessage({ kind: "discover", fromPeerId: "probe" } satisfies ControlMessage);
      const hasRetiringReply = () =>
        replies.some((m) => m.kind === "host-status" && m.phase === "retiring");
      await waitUntil(hasRetiringReply, 1000, "retiring status reply");
      ctrl.close();

      // Local queued write fails ECANCELED while close() still flushes /ack.txt durably!
      await expect(
        tabA.client.asyncCall("writeFile", ["/late.txt", false, false], new Uint8Array([1])),
      ).rejects.toMatchObject({ errno: 11 });

      await tabA.close();
      expect(store.index?.nodes.some((n) => n.kind === "file" && n.size === 10)).toBe(true);
    } finally {
      await tabA.close();
    }
  });

  test("MAX_PENDING_SETTLEMENTS (1024) cap triggers session reset before exceeding 1024", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-settle-cap-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      timings: { heartbeatIntervalMs: 5000, heartbeatTimeoutMs: 15000 },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      timings: { heartbeatIntervalMs: 5000, heartbeatTimeoutMs: 15000 },
    });

    try {
      const initialSessionId = tabB.backend.sessionId;
      // Drop all settled/unpin confirmations so pendingUnpins accumulates!
      hub.interceptor = (_ch, _sender, msg) => {
        if (
          msg &&
          typeof msg === "object" &&
          (Reflect.get(msg, "kind") === "settled" || Reflect.get(msg, "kind") === "unpin")
        ) {
          return false;
        }
      };

      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      // Trigger redundant canonical-handle unpins by calling resolve(".", ...) repeatedly!
      for (let i = 0; i < MAX_PENDING_SETTLEMENTS + 5; i++) {
        await tabB.client.asyncCall("resolve", [rootB, ".", true]);
        expect(tabB.backend.resources().multitabPeerPendingSettlements).toBeLessThanOrEqual(
          MAX_PENDING_SETTLEMENTS,
        );
        if (tabB.backend.sessionId !== initialSessionId) break;
      }
      await waitUntil(
        () => tabB.backend.sessionId !== undefined && tabB.backend.sessionId !== initialSessionId,
        2000,
        "session reset at settlement cap",
      );
      expect(tabB.backend.resources().multitabPeerPendingSettlements).toBeLessThanOrEqual(
        MAX_PENDING_SETTLEMENTS,
      );
    } finally {
      hub.interceptor = undefined;
      await tabB.close();
      await tabA.close();
    }
  });

  test("external-takeover receiver filter fails old cohort (epoch 1) while fresh cohort (epoch 3) ignores it", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-takeover-filter-${crypto.randomUUID()}`;

    // Old cohort at epoch 1
    const oldHost = await openTab(broker, hub, store, { clientId: "old-host", name });
    const oldPeer = await openTab(broker, hub, store, { clientId: "old-peer", name });
    const workspaceId = oldHost.backend.workspaceId!;
    // Advance store epoch to 2 (legacy) then 3 (fresh cohort)
    store.epoch = 2;
    store.lastExclusiveEpoch = 2;
    broker.crashClient("old-host");

    const freshHost = await openTab(broker, hub, store, { clientId: "fresh-host", name });
    const freshPeer = await openTab(broker, hub, store, { clientId: "fresh-peer", name });
    try {
      expect(freshHost.backend.workspaceId).toBe(workspaceId);
      expect(store.epoch).toBe(3);

      // Broadcast stale external-takeover(lastExclusiveEpoch: 2, affectedEpoch: 1) from oldHost
      const ctrl = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("indexeddb", name)}`,
        "stale",
      );
      ctrl.postMessage({
        kind: "external-takeover",
        attemptId: oldHost.backend.attemptId!,
        hostTerm: oldHost.backend.currentHostTerm.toString(16),
        workspaceId,
        lastExclusiveEpoch: 2,
        affectedEpoch: 1,
      } satisfies ControlMessage);

      await waitUntil(() => oldPeer.ownershipLostCount === 1, 1000, "oldPeer ownership lost");
      expect(freshHost.ownershipLostCount).toBe(0);
      expect(freshPeer.ownershipLostCount).toBe(0);

      // Fresh cohort continues operating undisturbed!
      await freshPeer.client.asyncCall(
        "writeFile",
        ["/ok.txt", false, false],
        new TextEncoder().encode("fresh"),
      );
      expect(
        new TextDecoder().decode(await freshHost.client.asyncCall("readFile", ["/ok.txt"])),
      ).toBe("fresh");
      ctrl.close();
    } finally {
      await freshPeer.close();
      await freshHost.close();
      await oldPeer.close();
      await oldHost.close();
    }
  });

  test("pre-ready OPFS native close failure propagates released: false through startup disposal without swallowing", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-preready-fail-${crypto.randomUUID()}`;

    const messages: any[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<any>) => void) | null,
      postMessage(msg: unknown) {
        messages.push(msg);
      },
    };
    const openedGate = Promise.withResolvers<void>();
    store.flushFault = { terminalOnClose: new Error("native OPFS handle refused to close") };

    const conn = createFilesystemConnection();
    installFilesystemWorker(scope, (_opts, _stage, signal, _wait, callbacks) =>
      MultiTabBackend.open({
        implementation: "opfs-memory",
        name,
        locks: broker.forClient("tab-pre"),
        createChannel: (c) => hub.create(c, "tab-pre"),
        openStorage: store.createOpener(broker, "tab-pre", "opfs-memory"),
        timings: FAST_TIMINGS,
        signal,
        onFatalError: callbacks?.onFatalError,
        hooks: {
          async beforeCutoverBarrier() {
            openedGate.resolve();
            await new Promise((r) => setTimeout(r, 80));
          },
        },
      }),
    );

    scope.onmessage?.(new MessageEvent("message", { data: { connect: conn.server } }));
    await openedGate.promise;
    // Concurrent dispose during startup!
    scope.onmessage?.(new MessageEvent("message", { data: { dispose: true } }));

    const hasDisposedAck = () => messages.some((m) => m.type === "filesystem-disposed");
    await waitUntil(hasDisposedAck, 3000, "filesystem-disposed ack");
    const disposed = messages.find((m) => m.type === "filesystem-disposed");
    expect(disposed.error).toBeTruthy();
    expect(disposed.released).toBe(false);
    conn.client.port.close();
    conn.server.port.close();
  });
});

// =============================================================================
// 4. Real notification-worker.ts + NetHost + Attach-Only GuestWatchTable Revocation
// =============================================================================

describe("attach-only GuestWatchTable revocation & real notification relay", () => {
  test("revokeFilesystemService increments watch.cells[3] and wakes parked NetHost via real notification-worker.ts once without spinning", async () => {
    const conn = createFilesystemConnection();
    const client = new FilesystemClient(conn.client);
    const watchCells = new Int32Array(conn.client.shared, WATCH_OFFSET, 4);
    const ownerStates = new Int32Array(conn.client.ownerStates);

    const makeWatchFs = (remote: boolean) => ({
      cells: watchCells,
      get revoked() {
        return Atomics.load(ownerStates, 0) !== 0;
      },
      remote,
      open: () => 1,
      read: () => ({ kind: "events" as const, events: [] }),
      close: () => {},
    });

    // Legacy (!remote): pending() stays false after revocation!
    const legacyTable = new GuestWatchTable(makeWatchFs(false));
    expect(legacyTable.open(1, false)).toBe(1);

    // Attach (remote: true): pending() returns true ONCE after revocation until watch_read observes ECANCELED!
    const attachTable = new GuestWatchTable(makeWatchFs(true));
    const watchId = attachTable.open(1, false);
    expect(watchId).toBe(1);

    // Spin up the REAL notification-worker.ts relay!
    const bridge = createNotificationBridge(
      new URL("../browser/notification-worker.ts", import.meta.url).href,
    );
    const scope = new NotificationWaitScope(bridge.connection, client);
    const netHost = new NetHost(createRing(), () => {});
    // Spawn a tiny background worker to revoke AFTER NetHost.poll(5000) has parked on the mixed notification word!
    const revokerUrl = URL.createObjectURL(
      new Blob(
        [
          `self.onmessage = ({ data }) => {
            setTimeout(() => {
              const ownerStates = new Int32Array(data.ownerStates);
              const watchCells = new Int32Array(data.shared, ${WATCH_OFFSET}, 4);
              Atomics.store(ownerStates, 0, 1);
              Atomics.add(watchCells, 3, 1);
              Atomics.notify(watchCells, 3);
              self.postMessage("revoked");
            }, 60);
          };`,
        ],
        { type: "application/javascript" },
      ),
    );
    const revoker = new Worker(revokerUrl);
    try {
      const waitSet = await scope.arm({ network: netHost });
      netHost.attachNotifications(waitSet, () => attachTable);

      const beforeWord = Atomics.load(watchCells, 3);
      revoker.postMessage({
        ownerStates: conn.client.ownerStates,
        shared: conn.client.shared,
      });

      const started = performance.now();
      const pollResult = netHost.poll(5000);
      const elapsed = performance.now() - started;

      expect(pollResult).toBe(1);
      expect(elapsed).toBeGreaterThanOrEqual(40);
      expect(elapsed).toBeLessThan(1500);
      expect(Atomics.load(watchCells, 3)).toBe(beforeWord + 1);

      // Also verify revokeFilesystemService() itself increments cells[3] synchronously!
      const conn2 = createFilesystemConnection();
      const client2 = new FilesystemClient(conn2.client);
      const watchCells2 = new Int32Array(conn2.client.shared, WATCH_OFFSET, 4);
      const before2 = Atomics.load(watchCells2, 3);
      revokeFilesystemService(conn2.client);
      expect(Atomics.load(watchCells2, 3)).toBe(before2 + 1);
      client2.dispose();
      conn2.client.port.close();
      conn2.server.port.close();

      // Legacy pending() MUST remain false after revocation!
      expect(legacyTable.pending()).toBe(false);
      // Attach pending() is true until watch_read observes ECANCELED (errno 11)!
      expect(attachTable.pending()).toBe(true);
      const readRes = attachTable.read(watchId, 256);
      expect(readRes.kind).toBe("error");
      if (readRes.kind === "error") expect(readRes.errno).toBe(11);

      // After ECANCELED is observed, pending() returns false so subsequent polls do NOT spin!
      expect(attachTable.pending()).toBe(false);
      const spinStart = performance.now();
      expect(netHost.poll(35)).toBe(0);
      expect(performance.now() - spinStart).toBeGreaterThanOrEqual(30);
    } finally {
      revoker.terminate();
      URL.revokeObjectURL(revokerUrl);
      netHost.dispose();
      scope.dispose();
      await bridge.dispose();
      client.dispose();
      conn.client.port.close();
      conn.server.port.close();
    }
  });
});

// =============================================================================
// 5. Additional Rev 24 §9 Pause-Point, Credit, Cold-Read, Watch, & Waiting Tests
// =============================================================================

describe("multitab Rev 24 pause-point & protocol invariants", () => {
  test("lost attached, req/res, and watch-wake frames recover cleanly via retry and heartbeat pong", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-lost-frames-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    // Drop the first attached frame -> idempotent attach retry succeeds without double-allocating credits!
    let droppedAttached = false;
    hub.interceptor = (_ch, _sender, msg) => {
      if (
        !droppedAttached &&
        msg &&
        typeof msg === "object" &&
        Reflect.get(msg, "kind") === "attached"
      ) {
        droppedAttached = true;
        return false;
      }
    };
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      expect(droppedAttached).toBe(true);
      expect(tabB.backend.currentRole).toBe("peer");
      // Only one peer slot allocated despite retry!
      expect(tabA.backend.resources().multitabHostCreditSlots).toBe(1);

      // Seed file and open watch on B
      await tabA.client.asyncCall(
        "writeFile",
        ["/seed.txt", false, false],
        new TextEncoder().encode("v1"),
      );
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const watchId: number = await tabB.client.asyncCall("watchOpen", [rootB, false]);

      // Drop watch-wake frame -> heartbeat pong.latestWakeSeq wakes watchCells[3]!
      let droppedWake = false;
      hub.interceptor = (_ch, _sender, msg) => {
        if (
          !droppedWake &&
          msg &&
          typeof msg === "object" &&
          Reflect.get(msg, "kind") === "watch-wake"
        ) {
          droppedWake = true;
          return false;
        }
      };
      const watchCellsB = new Int32Array(tabB.connection.client.shared, WATCH_OFFSET, 4);
      const beforeWake = Atomics.load(watchCellsB, 3);
      await tabA.client.asyncCall(
        "writeFile",
        ["/seed.txt", false, false],
        new TextEncoder().encode("v2"),
      );
      expect(droppedWake).toBe(true);
      await waitUntil(() => Atomics.load(watchCellsB, 3) > beforeWake, 1500, "pong wake recovery");

      // Drop a mutation req -> FIFO pong detects missing activeReqId -> session reset -> mutation fails EIO!
      let droppedWriteReq = false;
      let droppedReadReq = false;
      hub.interceptor = (_ch, _sender, msg) => {
        if (msg && typeof msg === "object" && Reflect.get(msg, "kind") === "req") {
          if (!droppedWriteReq && Reflect.get(msg, "op") === "writeFile") {
            droppedWriteReq = true;
            return false;
          }
          if (!droppedReadReq && Reflect.get(msg, "op") === "readFile") {
            droppedReadReq = true;
            return false;
          }
        }
      };
      const writeOutcome = tabB.client
        .asyncCall("writeFile", ["/lost.txt", false, false], new TextEncoder().encode("x"))
        .then(
          () => ({ ok: true as const }),
          (error) => ({ ok: false as const, error }),
        );
      const readOutcome = tabB.client.asyncCall("readFile", ["/seed.txt"]);

      const wRes = await writeOutcome;
      expect(wRes.ok).toBe(false);
      if (!wRes.ok) expect((wRes.error as FilesystemError).errno).toBe(29);
      // Pure stateless read retries automatically after session reset and succeeds!
      expect(new TextDecoder().decode(await readOutcome)).toBe("v2");
      // Watch opened before session reset delivers overflow!
      expect((await tabB.client.asyncCall("watchRead", [watchId])).kind).toBe("overflow");
    } finally {
      hub.interceptor = undefined;
      await tabB.close();
      await tabA.close();
    }
  });

  test("both cold-read directions revalidate via readVersion across cross-tab writes (#620)", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-cold-read-${crypto.randomUUID()}`;

    // Seed a cold file /cold.txt
    const seed = await openTab(broker, hub, store, { clientId: "seed", name });
    await seed.client.asyncCall(
      "writeFile",
      ["/cold.txt", false, false],
      new TextEncoder().encode("old-bytes"),
    );
    await seed.client.asyncCall("flush", []);
    await seed.close();

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      // Direction 1: Host-local cold descriptor read paused while Peer writes new bytes!
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      const resA = await tabA.client.asyncCall("resolve", [rootA, "cold.txt", true]);
      let pausedOnce = false;
      const readStarted = Promise.withResolvers<void>();
      const resumeRead = Promise.withResolvers<void>();
      store.beforeRead = async () => {
        if (!pausedOnce) {
          pausedOnce = true;
          readStarted.resolve();
          await resumeRead.promise;
        }
      };

      const coldReadA = tabA.client.asyncCall("read", [resA.node, 32, 0]);
      await readStarted.promise;
      // Peer overwrites /cold.txt while Host-local cold read is in flight!
      await tabB.client.asyncCall(
        "writeFile",
        ["/cold.txt", false, false],
        new TextEncoder().encode("peer-new!"),
      );
      resumeRead.resolve();

      const bytesA: Uint8Array = await coldReadA;
      expect(new TextDecoder().decode(bytesA)).toBe("peer-new!");

      // Direction 2: Reopen cold and pause Peer's cold descriptor read while Host writes new bytes!
      await tabA.client.asyncCall("flush", []);
      await tabB.close();
      await tabA.close();

      store.beforeRead = undefined;
      const tabA2 = await openTab(broker, hub, store, { clientId: "tab-A2", name });
      const tabB2 = await openTab(broker, hub, store, { clientId: "tab-B2", name });
      try {
        const rootB2: number = await tabB2.client.asyncCall("preopen", ["/"]);
        const resB2 = await tabB2.client.asyncCall("resolve", [rootB2, "cold.txt", true]);
        let pausedPeer = false;
        const pStarted = Promise.withResolvers<void>();
        const pResume = Promise.withResolvers<void>();
        store.beforeRead = async () => {
          if (!pausedPeer) {
            pausedPeer = true;
            pStarted.resolve();
            await pResume.promise;
          }
        };
        const coldReadB = tabB2.client.asyncCall("read", [resB2.node, 32, 0]);
        await pStarted.promise;
        await tabA2.client.asyncCall(
          "writeFile",
          ["/cold.txt", false, false],
          new TextEncoder().encode("host-new!"),
        );
        pResume.resolve();
        const bytesB: Uint8Array = await coldReadB;
        expect(new TextDecoder().decode(bytesB)).toBe("host-new!");
      } finally {
        await tabB2.close();
        await tabA2.close();
      }
      return;
    } catch (error) {
      await tabB.close();
      await tabA.close();
      throw error;
    }
  });

  test("mid-hydration readFile replacement refuses cold >32 MiB replacement with 0 bytes hydrated", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-mid-hydrate-${crypto.randomUUID()}`;

    const seed = await openTab(broker, hub, store, { clientId: "seed", name });
    await seed.client.asyncCall("writeFile", ["/p", false, false], new Uint8Array([1, 2, 3]));
    await seed.client.asyncCall("writeFile", ["/huge", false, false], new Uint8Array([9]));
    await seed.client.asyncCall("flush", []);
    await seed.close();
    const hugeNode = store.index!.nodes.find((n) => n.kind === "file" && n.size === 1)!;
    (hugeNode as { size: number }).size = MAX_STAGED_DOWNLOAD_BYTES + 4096;
    store.readCount = 0;

    let swapped = false;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      hooks: {
        async afterReadFilePrepare(path) {
          if (path === "/p" && !swapped) {
            swapped = true;
            await tabA.client.asyncCall("move", ["/huge", "/p"]);
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      let err: unknown;
      try {
        await tabB.client.asyncCall("readFile", ["/p"]);
      } catch (e) {
        err = e;
      }
      expect(err).toMatchObject({ errno: 22 });
      // Only the initial 3-byte /p was hydrated (1 read), NEVER /huge!
      expect(store.readCount).toBe(1);
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("overflow watchRead cancelled after final take & guest teardown rolls back batch and redelivers", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-watch-rollback-${crypto.randomUUID()}`;
    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      const watchId: number = await tabB.client.asyncCall("watchOpen", [
        await tabB.client.asyncCall("preopen", ["/"]),
        false,
      ]);

      // Trigger a watch event, submit watchRead, and cancel BEFORE consuming!
      await tabA.client.asyncCall(
        "writeFile",
        ["/rollback-target.txt", false, false],
        new TextEncoder().encode("1"),
      );
      const comp = tabB.client.submit("watchRead", [watchId]);
      // Wait for Host reply to arrive in shared request buffer, then cancel WITHOUT consuming!
      await waitUntil(() => comp.ready, 1500, "watchRead reply ready");
      comp.cancel();
      comp.release();

      // Wait briefly for watchAck(false) rollback to reach Host and re-arm wake
      await new Promise((r) => setTimeout(r, 40));

      // Next watchRead MUST redeliver the rolled-back event!
      const redelivered = await tabB.client.asyncCall("watchRead", [watchId]);
      expect(redelivered.kind).toBe("events");
      expect(
        redelivered.events.some((e: { name: string | null }) => e.name === "rollback-target.txt"),
      ).toBe(true);
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("queued legacy writer veto (externalPending) & hard-frozen OPFS wait cancel cleanly with ECANCELED on dispose()", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-veto-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    // Freeze A's channels (simulating frozen IndexedDB Host holding storageLock + attach-claim)
    hub.killOwner("tab-A");
    // Enqueue a legacy wait opener on storageLock (creating externalPending === true!)
    const legacyAbort = new AbortController();
    const legacyWait = broker
      .forClient("legacy-waiter")
      .request(
        storageLockNameFor("indexeddb", name),
        { mode: "exclusive", signal: legacyAbort.signal },
        () => {},
      )
      .catch(() => {});

    const tabBAbort = new AbortController();
    const tabBStates: string[] = [];
    const tabBOpening = MultiTabBackend.open({
      implementation: "indexeddb",
      name,
      locks: broker.forClient("tab-B"),
      createChannel: (c) => hub.create(c, "tab-B"),
      openStorage: store.createOpener(broker, "tab-B", "indexeddb"),
      readEpochMetadata: async () => ({
        epoch: store.epoch,
        lastExclusiveEpoch: store.lastExclusiveEpoch,
      }),
      timings: FAST_TIMINGS,
      signal: tabBAbort.signal,
      onState: (s) => tabBStates.push(s),
    }).then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error }),
    );

    try {
      await waitUntil(
        () => tabBStates.includes("waiting"),
        2000,
        "tabB enters waiting due to legacy veto",
      );
      // Verify tabA still holds storageLock (tabB refused to steal!)
      expect(broker.hasLock(storageLockNameFor("indexeddb", name), "tab-A")).toBe(true);
      // Cancel tabB via dispose/abort -> fails cleanly with ECANCELED (11)!
      tabBAbort.abort();
      const res = await tabBOpening;
      expect(res.ok).toBe(false);
      if (!res.ok) expect((res.error as { errno?: number }).errno).toBe(11);
    } finally {
      legacyAbort.abort();
      await legacyWait;
      await tabA.close();
    }
  });

  test("per-attempt attemptId mismatch and late host-ready during steal abort recovery without evicting live Host", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-late-ready-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    // Suppress tabA's initial discover replies so tabB enters recovery, then answer host-ready during beforeRecoverySteal!
    let blockDiscover = true;
    hub.interceptor = (_ch, sender, msg) => {
      if (
        blockDiscover &&
        sender.ownerTag === "tab-A" &&
        msg &&
        typeof msg === "object" &&
        Reflect.get(msg, "kind") === "host-ready"
      ) {
        return false;
      }
    };

    let sawBeforeSteal = false;
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      hooks: {
        async beforeRecoverySteal() {
          sawBeforeSteal = true;
          blockDiscover = false;
          // Tab A wakes up and sends host-ready BEFORE steal runs -> continuous targetResponded must abort steal!
          const ctrl = hub.create(
            `waffle:multitab:v2:ctrl:${multitabScope("indexeddb", name)}`,
            "tab-A",
          );
          ctrl.postMessage({
            kind: "host-ready",
            attemptId: tabA.backend.attemptId!,
            clientId: tabA.backend.lockClientId,
            hostTerm: tabA.backend.currentHostTerm.toString(16),
            workspaceId: tabA.backend.workspaceId!,
            storageEpoch: store.epoch,
            lastExclusiveEpoch: store.lastExclusiveEpoch,
          } satisfies ControlMessage);
          ctrl.close();
          await new Promise((r) => setTimeout(r, 15));
        },
      },
    });
    try {
      expect(sawBeforeSteal).toBe(true);
      // Tab A was NEVER evicted and remains Host; Tab B attached cleanly as Peer!
      expect(tabA.backend.currentRole).toBe("host");
      expect(tabB.backend.currentRole).toBe("peer");
      expect(broker.hasLock(storageLockNameFor("indexeddb", name), "tab-A")).toBe(true);
    } finally {
      hub.interceptor = undefined;
      await tabB.close();
      await tabA.close();
    }
  });

  test("in-flight Peer watchRead resolves with overflow (never EIO) when Host fails terminally", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-watch-term-${crypto.randomUUID()}`;

    const publishGate = Promise.withResolvers<void>();
    let pausedWatchRead = false;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeHostReplyPublish(op) {
          if (op === "watchRead" && !pausedWatchRead) {
            pausedWatchRead = true;
            await publishGate.promise;
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });
    try {
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const watchId: number = await tabB.client.asyncCall("watchOpen", [rootB, false]);

      // Start an in-flight watchRead paused on Host, drop host-failed so EIO RPC reply arrives FIRST!
      hub.interceptor = (_ch, _sender, msg) => {
        if (msg && typeof msg === "object" && Reflect.get(msg, "kind") === "host-failed") {
          return false;
        }
      };
      const inFlightRead = tabB.client.asyncCall("watchRead", [watchId]);
      await waitUntil(() => pausedWatchRead, 2000, "watchRead paused on Host");

      // Trigger terminal OPFS failure on Host A!
      store.flushFault = { terminal: new Error("terminal opfs failure") };
      await expect(tabA.client.asyncCall("flush", [])).rejects.toThrow();
      publishGate.resolve();

      // Even though EIO arrived BEFORE host-failed (which was dropped!), watchRead MUST resolve with overflow!
      const batch = await inFlightRead;
      expect(batch.kind).toBe("overflow");
    } finally {
      hub.interceptor = undefined;
      await tabB.close();
      hub.killOwner("tab-A");
      await tabA.close().catch(() => {});
    }
  });

  test("cold readFile queued on Peer during abrupt Host crash hydrates cleanly on promoted Host (IndexedDB and OPFS)", async () => {
    for (const impl of ["indexeddb", "opfs-memory"] as const) {
      const broker = new MockLockBroker();
      const hub = new MockBroadcastHub();
      const store = new MockSharedStore();
      const name = `ws-cold-promote-${impl}-${crypto.randomUUID()}`;

      const tabA = await openTab(broker, hub, store, {
        clientId: "tab-A",
        name,
        implementation: impl,
      });
      const tabB = await openTab(broker, hub, store, {
        clientId: "tab-B",
        name,
        implementation: impl,
      });
      try {
        await tabA.client.asyncCall(
          "writeFile",
          ["/cold-after-crash.txt", false, false],
          new TextEncoder().encode(`payload-${impl}`),
        );
        await tabA.client.asyncCall("flush", []);

        // Abruptly crash Host A and immediately issue a Peer readFile while Tab B is still Peer/failover!
        hub.killOwner("tab-A");
        broker.crashClient("tab-A");
        const bytes: Uint8Array = await tabB.client.asyncCall("readFile", [
          "/cold-after-crash.txt",
        ]);
        expect(new TextDecoder().decode(bytes)).toBe(`payload-${impl}`);
        expect(tabB.backend.currentRole).toBe("host");
      } finally {
        await tabB.close();
        await tabA.close().catch(() => {});
      }
    }
  });

  test("OPFS startup racing storage open with host-ready closes storage cleanly and attaches as Peer", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-opfs-race-${crypto.randomUUID()}`;

    const enteredOpen = Promise.withResolvers<void>();
    let closedRacedStorage = false;
    let tabA: TestTab | undefined;
    try {
      // Drop Tab B's host-status so Tab A does not wait for Tab B and mounts as Host immediately.
      hub.interceptor = (_ch, _sender, msg) => {
        if (msg && typeof msg === "object" && Reflect.get(msg, "kind") === "host-status") {
          return false;
        }
      };
      const openingB = MultiTabBackend.open({
        implementation: "opfs-memory",
        name,
        locks: broker.forClient("tab-B"),
        createChannel: (ch) => hub.create(ch, "tab-B"),
        timings: FAST_TIMINGS,
        openStorage: async (_impl, _n, opts) => {
          enteredOpen.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) resolve();
            else opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          // Simulate a racing storage handle that resolved right as host-ready fired
          return {
            load: async () => undefined,
            read: async () => new Uint8Array(),
            readRange: async () => new Uint8Array(),
            retainPayload: () => ({ release() {} }),
            checkPayload: () => {},
            persist: async () => {},
            flush: async () => {},
            reserveIdentity: async () => ({ workspace: crypto.randomUUID(), era: 1n }),
            async close() {
              closedRacedStorage = true;
            },
          };
        },
      });
      await enteredOpen.promise;
      // Tab A sees free storageLock, mounts as Host, and broadcasts host-ready!
      tabA = await openTab(broker, hub, store, {
        clientId: "tab-A",
        name,
        implementation: "opfs-memory",
      });
      const backendB = await openingB;
      try {
        expect(closedRacedStorage).toBe(true);
        expect(backendB.currentRole).toBe("peer");
      } finally {
        await backendB.close();
      }
    } finally {
      hub.interceptor = undefined;
      if (tabA) await tabA.close();
    }
  });

  test("chunked upload interrupted by stepping-down refunds hostUsedUploadBytes and succeeds on retry", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-upload-accounting-${crypto.randomUUID()}`;
    const flushGate = Promise.withResolvers<void>();
    let triggered = false;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeCooperativeFlush() {
          await flushGate.promise;
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });
    try {
      store.flushFault = { failOnce: new Error("transient cooperative flush failure") };
      // Intercept the second chunk-put to trigger cooperative step-down mid-upload!
      hub.interceptor = (_ch, _sender, msg) => {
        if (
          !triggered &&
          msg &&
          typeof msg === "object" &&
          Reflect.get(msg, "kind") === "chunk-put" &&
          Reflect.get(msg, "offset") === 1024 * 1024
        ) {
          triggered = true;
          const ctrl = hub.create(
            `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
            "trigger",
          );
          ctrl.postMessage({
            kind: "cooperative-step-down",
            targetAttemptId: tabA.backend.attemptId!,
            targetTerm: tabA.backend.currentHostTerm.toString(16),
          } satisfies ControlMessage);
          ctrl.close();
          setTimeout(() => flushGate.resolve(), 25);
        }
      };

      const big = new Uint8Array(1536 * 1024);
      big[0] = 42;
      big[big.length - 1] = 99;
      await tabB.client.asyncCall("writeFile", ["/retried-big.bin", false, false], big);
      const readBack: Uint8Array = await tabA.client.asyncCall("readFile", ["/retried-big.bin"]);
      expect(readBack.byteLength).toBe(big.byteLength);
      expect(readBack[0]).toBe(42);
      expect(readBack[readBack.length - 1]).toBe(99);
      expect(tabA.backend.resources().multitabHostUsedUploadBytes).toBe(0);
    } finally {
      hub.interceptor = undefined;
      flushGate.resolve();
      await tabB.close();
      await tabA.close();
    }
  });

  test("session reset with Host death falls through to failover and replayed readdirPage tags fresh dirEpoch", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-reset-failover-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      for (let i = 0; i < 6; i++) {
        await tabA.client.asyncCall(
          "writeFile",
          [`/entry-${i}.txt`, false, false],
          new Uint8Array([i]),
        );
      }
      await tabA.client.asyncCall("flush", []);

      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      // Drop the first readdirPage reply AND kill Host A right when reset starts!
      let dropped = false;
      hub.interceptor = (_ch, _sender, msg) => {
        if (!dropped && msg && typeof msg === "object" && Reflect.get(msg, "kind") === "res") {
          dropped = true;
          setTimeout(() => {
            hub.killOwner("tab-A");
            broker.crashClient("tab-A");
          }, 10);
          return false;
        }
      };

      const page1: Uint8Array = await tabB.client.asyncCall("readdirPage", [rootB, 0n, 96]);
      expect(page1.byteLength).toBeGreaterThan(0);
      // Extract next cookie from page1 and verify continuation succeeds on fresh dirEpoch!
      const view = new DataView(page1.buffer, page1.byteOffset, page1.byteLength);
      let cursor = 0;
      let nextCookie = 0n;
      while (cursor + 24 <= page1.byteLength) {
        nextCookie = view.getBigUint64(cursor, true);
        const nameLen = view.getUint32(cursor + 16, true);
        cursor += 24 + nameLen;
      }
      if (nextCookie >= 3n) {
        const page2: Uint8Array = await tabB.client.asyncCall("readdirPage", [
          rootB,
          nextCookie,
          4096,
        ]);
        expect(page2).toBeInstanceOf(Uint8Array);
      }
      expect(tabB.backend.currentRole).toBe("host");
    } finally {
      hub.interceptor = undefined;
      await tabB.close();
      await tabA.close().catch(() => {});
    }
  });

  test("disposal joins in-flight Peer promotion paused before cutover barrier before releasing locks", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-dispose-promote-${crypto.randomUUID()}`;
    const cutoverEntered = Promise.withResolvers<void>();
    const releaseCutover = Promise.withResolvers<void>();

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      hooks: {
        async beforeCutoverBarrier() {
          cutoverEntered.resolve();
          await releaseCutover.promise;
        },
      },
    });
    try {
      hub.killOwner("tab-A");
      broker.crashClient("tab-A");
      await cutoverEntered.promise;
      // Peer B now holds the IndexedDB writer lock mid-promotion (before cutover barrier)!
      expect(broker.hasLock(`bun-wasm:filesystem:indexeddb:${name}`)).toBe(true);

      let shutdownResolved = false;
      const shutdownPromise = tabB.service.shutdown().then(() => {
        shutdownResolved = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      // Shutdown MUST NOT resolve while promotion still holds storageLock!
      expect(shutdownResolved).toBe(false);
      expect(broker.hasLock(`bun-wasm:filesystem:indexeddb:${name}`)).toBe(true);

      releaseCutover.resolve();
      await shutdownPromise;
      expect(shutdownResolved).toBe(true);
      expect(broker.hasLock(`bun-wasm:filesystem:indexeddb:${name}`)).toBe(false);
      expect(broker.heldNames()).toEqual([]);
    } finally {
      releaseCutover.resolve();
      await tabB.close().catch(() => {});
      await tabA.close().catch(() => {});
    }
  });

  test("Host-local cold descriptor read and chunk-get enforce lease and terminal state at reply time", async () => {
    const { store, tabA, readEntered, releaseRead, node } = await openColdLeaseHost("read");
    try {
      const pendingRead = tabA.client.asyncCall("read", [node, 32, 0]);
      await readEntered.promise;
      // Expire lease AND latch beginDispose() so renewal cannot extend it!
      await new Promise((r) => setTimeout(r, 110));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      tabA.backend.beginDispose();
      releaseRead.resolve();

      await expect(pendingRead).rejects.toMatchObject({ errno: 11 });
    } finally {
      store.beforeRead = undefined;
      releaseRead.resolve();
      await tabA.close();
    }
  });

  // A long task on the Host's worker delays the renewal timer past the lease. The Host still
  // holds its locks, so a running operation renews and finishes instead of failing ECANCELED
  // (bun install in bun-wasm failed this way: "Operation canceled (os error 11)").
  for (const operation of ["read", "write"] as const) {
    test(`Host-local ${operation} whose lease lapses while it waits renews and completes`, async () => {
      const { store, tabA, readEntered, releaseRead, node } = await openColdLeaseHost(operation);
      try {
        const pending =
          operation === "read"
            ? tabA.client.asyncCall("read", [node, 32, 0])
            : tabA.client.asyncCall("write", [node, 0], new TextEncoder().encode("SECRET"));
        await readEntered.promise;
        await new Promise((r) => setTimeout(r, 110));
        expect(tabA.backend.isLeaseValid()).toBe(false);
        releaseRead.resolve();

        const value = await pending;
        if (operation === "read") expect(new TextDecoder().decode(value)).toBe("secret-cold");
        const after = await tabA.client.asyncCall("readFile", ["/cold.txt"]);
        const expected = operation === "read" ? "secret-cold" : "SECRET-cold";
        expect(new TextDecoder().decode(after)).toBe(expected);
        expect(tabA.backend.isLeaseValid()).toBe(true);
      } finally {
        store.beforeRead = undefined;
        releaseRead.resolve();
        await tabA.close();
      }
    });
  }

  // In the boundary case the write's first look at the lease in the queue still sees it valid,
  // and the next look sees it lapsed.
  for (const boundary of [false, true])
    test(`Host-local write queued behind a long synchronous listFiles renews its lapsed lease${boundary ? " that lapses between two checks" : ""}`, async () => {
      const broker = new MockLockBroker();
      const hub = new MockBroadcastHub();
      const store = new MockSharedStore();
      const name = `ws-lease-serial-${crypto.randomUUID()}`;
      const tabA = await openTab(broker, hub, store, {
        clientId: "tab-A",
        name,
        timings: { leaseDurationMs: 80, leaseRenewMs: 5000 },
      });
      try {
        await tabA.client.asyncCall(
          "writeFile",
          ["/a.txt", false, false],
          new TextEncoder().encode("a"),
        );
        await tabA.backend.renewLeaseNow();
        const backend = tabA.backend as unknown as { isLeaseValid(): boolean };
        const isLeaseValid = backend.isLeaseValid.bind(backend);
        let stale = false;
        backend.isLeaseValid = () => {
          if (!stale) return isLeaseValid();
          stale = false;
          return true;
        };
        const persistent = Reflect.get(tabA.backend, "persistent") as {
          execute(operation: string, args: unknown[], data: Uint8Array): unknown;
        };
        const execute = persistent.execute.bind(persistent);
        let write: unknown;
        // A walk of a large tree: one synchronous task longer than the lease, while another
        // client's write, admitted with a valid lease, waits behind it in the Host queue.
        persistent.execute = (operation, args, data) => {
          if (operation === "listFiles" && write === undefined) {
            write = tabA.backend.execute(
              "writeFile",
              ["/b.txt", false, false],
              new TextEncoder().encode("b"),
            );
            Bun.sleepSync(120);
            stale = boundary;
          }
          return execute(operation, args, data);
        };
        expect(await tabA.client.asyncCall("listFiles", ["/"])).toContain("/a.txt");
        await write;
        expect(stale).toBe(false);
        const read = await tabA.client.asyncCall("readFile", ["/b.txt"]);
        expect(new TextDecoder().decode(read)).toBe("b");
      } finally {
        await tabA.close();
      }
    });

  test("Host-local write whose lease lapses between two lease checks renews instead of failing", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-lease-boundary-${crypto.randomUUID()}`;
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      timings: { leaseDurationMs: 80, leaseRenewMs: 5000 },
    });
    try {
      await tabA.backend.renewLeaseNow();
      await new Promise((r) => setTimeout(r, 110));
      const backend = tabA.backend as unknown as { isLeaseValid(): boolean };
      const isLeaseValid = backend.isLeaseValid.bind(backend);
      expect(isLeaseValid()).toBe(false);
      // The deadline passes right after the call's first look at the lease, as it does when a
      // late renewal leaves a few milliseconds of validity on a loaded device.
      let stale = true;
      backend.isLeaseValid = () => {
        if (!stale) return isLeaseValid();
        stale = false;
        return true;
      };
      await tabA.backend.execute(
        "writeFile",
        ["/b.txt", false, false],
        new TextEncoder().encode("b"),
      );
      expect(stale).toBe(false);
      const read = await tabA.client.asyncCall("readFile", ["/b.txt"]);
      expect(new TextDecoder().decode(read)).toBe("b");
    } finally {
      await tabA.close();
    }
  });

  test("a renewal that finishes after its own deadline is retried, not failed", async () => {
    let slowChecks = 0;
    const cold = await openColdLeaseHost("slow-renewal", {
      async afterLeaseCheck() {
        if (slowChecks === 0) return;
        slowChecks--;
        await new Promise((r) => setTimeout(r, 100));
      },
    });
    const { tabA, releaseRead, node } = cold;
    try {
      releaseRead.resolve();
      await new Promise((r) => setTimeout(r, 110));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      // Every check takes longer than the 80 ms lease, twice, as on a loaded phone.
      slowChecks = 2;
      const read = await tabA.client.asyncCall("read", [node, 32, 0]);
      expect(new TextDecoder().decode(read)).toBe("secret-cold");
      expect(slowChecks).toBe(0);
      expect(tabA.backend.isLeaseValid()).toBe(true);
    } finally {
      cold.store.beforeRead = undefined;
      await tabA.close();
    }
  });

  for (const failure of ["late", "throwing"] as const) {
    test(`a renewal that is always ${failure} fails the call with ECANCELED instead of waiting forever`, async () => {
      let failing = false;
      const cold = await openColdLeaseHost(`renewal-${failure}`, {
        async afterLeaseCheck() {
          if (!failing) return;
          if (failure === "throwing") throw new Error("injected lock query failure");
          await new Promise((r) => setTimeout(r, 100));
        },
      });
      const { tabA, releaseRead, node } = cold;
      try {
        releaseRead.resolve();
        await new Promise((r) => setTimeout(r, 110));
        expect(tabA.backend.isLeaseValid()).toBe(false);
        failing = true;
        await expect(tabA.client.asyncCall("read", [node, 32, 0])).rejects.toMatchObject({
          errno: 11,
        });
      } finally {
        failing = false;
        cold.store.beforeRead = undefined;
        await tabA.close();
      }
    });
  }

  test("a watch opened and read across lapsed leases and a late renewal keeps delivering events", async () => {
    let slowChecks = 0;
    const cold = await openColdLeaseHost("watch", {
      async afterLeaseCheck() {
        if (slowChecks === 0) return;
        slowChecks--;
        await new Promise((r) => setTimeout(r, 100));
      },
    });
    const { tabA, releaseRead } = cold;
    const lapse = async () => {
      await new Promise((r) => setTimeout(r, 110));
      expect(tabA.backend.isLeaseValid()).toBe(false);
    };
    try {
      releaseRead.resolve();
      cold.store.beforeRead = undefined;
      const root: number = await tabA.client.asyncCall("preopen", ["/"]);
      await lapse();
      const watchId: number = await tabA.client.asyncCall("watchOpen", [root, true]);
      for (const name of ["first.txt", "second.txt"]) {
        await tabA.client.asyncCall(
          "writeFile",
          [`/${name}`, false, false],
          new TextEncoder().encode(name),
        );
        await lapse();
        // The read's first renewal lands past its own deadline, as on a loaded worker.
        slowChecks = 1;
        const batch = await tabA.client.asyncCall("watchRead", [watchId]);
        expect(batch.kind).toBe("events");
        expect(batch.events.some((e: { name: string | null }) => e.name === name)).toBe(true);
      }
      await tabA.client.asyncCall("watchClose", [watchId]);
    } finally {
      slowChecks = 0;
      await tabA.close();
    }
  });

  test("flush() on a Host whose lease lapsed renews and flushes", async () => {
    const cold = await openColdLeaseHost("flush");
    const { tabA, releaseRead } = cold;
    try {
      releaseRead.resolve();
      cold.store.beforeRead = undefined;
      await new Promise((r) => setTimeout(r, 110));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      await tabA.backend.flush();
      expect(tabA.backend.isLeaseValid()).toBe(true);
    } finally {
      await tabA.close();
    }
  });

  test("Host-local write whose lease lapses while another tab takes over never writes", async () => {
    const leasePause = Promise.withResolvers<void>();
    const leasePaused = Promise.withResolvers<void>();
    let pauseNextLeaseCheck = false;
    const cold = await openColdLeaseHost("takeover", {
      async beforeLeaseCheck() {
        if (!pauseNextLeaseCheck) return;
        pauseNextLeaseCheck = false;
        leasePaused.resolve();
        await leasePause.promise;
      },
    });
    const { hub, store, tabA, readEntered, releaseRead, node } = cold;
    const tabB = await openTab(cold.broker, hub, store, { clientId: "tab-B", name: cold.name });
    try {
      const write = tabA.client
        .asyncCall("write", [node, 0], new TextEncoder().encode("STALE!"))
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await readEntered.promise;
      await new Promise((r) => setTimeout(r, 110));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      // The write's retry starts a renewal; hold it while B steals storage and promotes.
      pauseNextLeaseCheck = true;
      store.beforeRead = undefined;
      releaseRead.resolve();
      await leasePaused.promise;
      let muteA = true;
      hub.interceptor = (_ch, sender) => {
        if (muteA && sender.ownerTag === "tab-A") return false;
      };
      await waitUntil(() => tabB.backend.currentRole === "host", 4000, "tabB promoted");
      muteA = false;
      hub.interceptor = undefined;
      leasePause.resolve();

      expect(await write).toMatchObject({ errno: 11 });
      const onB = await tabB.client.asyncCall("readFile", ["/cold.txt"]);
      expect(new TextDecoder().decode(onB)).toBe("secret-cold");
    } finally {
      hub.interceptor = undefined;
      store.beforeRead = undefined;
      releaseRead.resolve();
      leasePause.resolve();
      await tabB.close();
      await tabA.close();
    }
  });

  test("guest watch_next uses host watchDrain, falls back on peer, upgrades on promotion, and retries late lease renewal", async () => {
    const clientUrl = new URL("../fs/client.ts", import.meta.url).href;
    const guestWatchUrl = new URL("../core/guest-watch.ts", import.meta.url).href;
    const workerSrc = `
      import { FilesystemClient } from ${JSON.stringify(clientUrl)};
      import { GuestWatchTable } from ${JSON.stringify(guestWatchUrl)};
      let client, table, root;
      const calls = { read: 0, drain: 0 };
      const decoder = new TextDecoder();
      function decode(records) {
        return records.map((r) => {
          const view = new DataView(r.buffer, r.byteOffset, r.byteLength);
          const len = view.getUint32(4, true);
          return { type: r[0], name: len === 0xffffffff ? null : decoder.decode(r.subarray(8, 8 + len)) };
        });
      }
      self.onmessage = ({ data }) => {
        try {
          if (data.cmd === "init") {
            client = new FilesystemClient(data.connection);
            const raw = client.watches;
            const counted = {
              get cells() { return raw.cells; },
              get revoked() { return raw.revoked; },
              get remote() { return raw.remote; },
              get canDrain() { return raw.canDrain; },
              open: (h, rec) => raw.open(h, rec),
              read: (id) => { calls.read++; return raw.read(id); },
              drain: () => { calls.drain++; return raw.drain(); },
              close: (id) => raw.close(id),
            };
            table = new GuestWatchTable(counted);
            root = client.preopen("/");
            self.postMessage({ seq: data.seq, ok: true, canDrain: raw.canDrain, remote: raw.remote });
            return;
          }
          if (data.cmd === "caps") {
            self.postMessage({ seq: data.seq, ok: true, canDrain: client.watches.canDrain, remote: client.watches.remote, calls: { ...calls } });
            return;
          }
          if (data.cmd === "openDir") {
            const resolved = client.resolve(root, data.path, true);
            const id = table.open(resolved.node, !!data.recursive);
            self.postMessage({ seq: data.seq, ok: true, id });
            return;
          }
          if (data.cmd === "next") {
            const res = table.readNext(65536);
            self.postMessage({
              seq: data.seq,
              ok: true,
              result: res.kind === "records" ? { kind: res.kind, id: res.id, records: decode(res.records) } : res,
              calls: { ...calls },
            });
            return;
          }
          if (data.cmd === "close") {
            const rc = table.close(data.id);
            self.postMessage({ seq: data.seq, ok: true, rc });
            return;
          }
          if (data.cmd === "dispose") {
            table.drop();
            client.dispose();
            self.postMessage({ seq: data.seq, ok: true });
          }
        } catch (error) {
          self.postMessage({ seq: data.seq, ok: false, errno: error?.errno, message: String(error?.message ?? error) });
        }
      };
    `;
    const workerUrl = URL.createObjectURL(
      new Blob([workerSrc], { type: "application/javascript" }),
    );
    const spawnGuest = (tab: TestTab) => {
      const conn = createFilesystemConnection(
        createProcessFilesystemIdentity(tab.connection.client),
      );
      tab.service.connect(conn.server);
      const worker = new Worker(workerUrl);
      let seq = 0;
      const pending = new Map<
        number,
        { resolve: (v: any) => void; reject: (e: unknown) => void }
      >();
      worker.onmessage = ({ data }: MessageEvent<any>) => {
        const entry = pending.get(data.seq);
        if (!entry) return;
        pending.delete(data.seq);
        if (data.ok) entry.resolve(data);
        else entry.reject(Object.assign(new Error(data.message), { errno: data.errno }));
      };
      const call = (msg: Record<string, unknown>, transfer: Transferable[] = []) => {
        const id = ++seq;
        const { promise, resolve, reject } = Promise.withResolvers<any>();
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...msg, seq: id }, transfer);
        return promise;
      };
      let disposed = false;
      return {
        call,
        async init() {
          return call({ cmd: "init", connection: conn.client }, [conn.client.port]);
        },
        async dispose() {
          if (disposed) return;
          disposed = true;
          await call({ cmd: "dispose" }).catch(() => {});
          worker.terminate();
          conn.server.port.close();
        },
      };
    };

    // Part A: Host uses watchDrain; Peer uses per-watch fallback; Promoted Peer upgrades to watchDrain!
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-guest-drain-${crypto.randomUUID()}`;
    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    const guestA = spawnGuest(tabA);
    const guestB = spawnGuest(tabB);
    try {
      await tabA.client.asyncCall("mkdirp", ["/d1"]);
      await tabA.client.asyncCall("mkdirp", ["/d2"]);
      const initA = await guestA.init();
      const initB = await guestB.init();
      expect(initA.remote).toBe(true);
      expect(initA.canDrain).toBe(true);
      expect(initB.remote).toBe(true);
      expect(initB.canDrain).toBe(false);

      // Host A opens 2 watches, writes to /d2/h.txt -> readNext drains in 1 watchDrain RPC, 0 watchRead RPCs!
      const wA1 = (await guestA.call({ cmd: "openDir", path: "d1" })).id as number;
      const wA2 = (await guestA.call({ cmd: "openDir", path: "d2" })).id as number;
      expect(wA1).toBeGreaterThan(0);
      await tabA.client.asyncCall(
        "writeFile",
        ["/d2/h.txt", false, false],
        new TextEncoder().encode("h"),
      );
      const nextA = await guestA.call({ cmd: "next" });
      expect(nextA.result.kind).toBe("records");
      expect(nextA.result.id).toBe(wA2);
      expect(nextA.result.records.some((r: { name: string | null }) => r.name === "h.txt")).toBe(
        true,
      );
      expect(nextA.calls.drain).toBe(1);
      expect(nextA.calls.read).toBe(0);

      // Peer B opens watch on /d1, Host A writes /d1/p.txt -> Peer B delivers via read fallback (0 drain RPCs).
      const wB1 = (await guestB.call({ cmd: "openDir", path: "d1" })).id as number;
      await tabA.client.asyncCall(
        "writeFile",
        ["/d1/p.txt", false, false],
        new TextEncoder().encode("p"),
      );
      const nextB = await guestB.call({ cmd: "next" });
      expect(nextB.result.kind).toBe("records");
      expect(nextB.result.id).toBe(wB1);
      expect(nextB.result.records.some((r: { name: string | null }) => r.name === "p.txt")).toBe(
        true,
      );
      expect(nextB.calls.drain).toBe(0);
      expect(nextB.calls.read).toBeGreaterThan(0);

      // Takeover: Host A closes gracefully -> Peer B promotes to Host -> canDrain flips true!
      await guestA.dispose();
      await tabA.close();
      await waitUntil(() => tabB.backend.currentRole === "host", 4000, "tabB host promotion");
      expect((await guestB.call({ cmd: "caps" })).canDrain).toBe(true);

      // Pre-promotion watch wB1 reports honest OVERFLOW through host drain!
      const ovB = await guestB.call({ cmd: "next" });
      expect(ovB.result).toMatchObject({
        kind: "records",
        id: wB1,
        records: [{ type: 3, name: null }],
      });
      expect(ovB.calls.drain).toBe(1);
      await guestB.call({ cmd: "close", id: wB1 });

      // New watches on promoted Host B use batched watchDrain (0 additional watchRead RPCs)!
      const readsBefore = (await guestB.call({ cmd: "caps" })).calls.read as number;
      const wB2 = (await guestB.call({ cmd: "openDir", path: "d1" })).id as number;
      const wB3 = (await guestB.call({ cmd: "openDir", path: "d2" })).id as number;
      await tabB.client.asyncCall(
        "writeFile",
        ["/d2/promoted.txt", false, false],
        new TextEncoder().encode("ok"),
      );
      const afterPromote = await guestB.call({ cmd: "next" });
      expect(afterPromote.result.kind).toBe("records");
      expect(afterPromote.result.id).toBe(wB3);
      expect(
        afterPromote.result.records.some((r: { name: string | null }) => r.name === "promoted.txt"),
      ).toBe(true);
      expect(afterPromote.calls.read).toBe(readsBefore);
      expect(afterPromote.calls.drain).toBeGreaterThanOrEqual(2);
      await guestB.call({ cmd: "close", id: wB2 });
      await guestB.call({ cmd: "close", id: wB3 });
    } finally {
      await guestA.dispose();
      await guestB.dispose();
      await tabB.close();
      await tabA.close();
    }

    // Part B: Late lease renewal on Host watchDrain retries via #655's renewLapsedLease and never permanently overflows!
    let slowChecks = 0;
    let alwaysLate = false;
    const cold = await openColdLeaseHost("watch-drain", {
      async afterLeaseCheck() {
        if (alwaysLate) {
          await new Promise((r) => setTimeout(r, 100));
          return;
        }
        if (slowChecks === 0) return;
        slowChecks--;
        await new Promise((r) => setTimeout(r, 100));
      },
    });
    const guestC = spawnGuest(cold.tabA);
    const lapse = async () => {
      await new Promise((r) => setTimeout(r, 110));
      expect(cold.tabA.backend.isLeaseValid()).toBe(false);
    };
    try {
      cold.releaseRead.resolve();
      cold.store.beforeRead = undefined;
      await cold.tabA.client.asyncCall("mkdirp", ["/w"]);
      await guestC.init();
      const wC = (await guestC.call({ cmd: "openDir", path: "w" })).id as number;

      // Single late renewal retries and delivers event without overflowing!
      await cold.tabA.client.asyncCall(
        "writeFile",
        ["/w/one.txt", false, false],
        new TextEncoder().encode("1"),
      );
      await lapse();
      slowChecks = 1;
      const res1 = await guestC.call({ cmd: "next" });
      expect(res1.result.kind).toBe("records");
      expect(res1.result.id).toBe(wC);
      expect(res1.result.records.some((r: { name: string | null }) => r.name === "one.txt")).toBe(
        true,
      );
      expect(res1.calls.drain).toBe(1);
      expect(res1.calls.read).toBe(0);
      expect(slowChecks).toBe(0);

      // Renewal that exhausts its budget reports one overflow WITHOUT permanently overflowing the service watch!
      const rootH: number = await cold.tabA.client.asyncCall("preopen", ["/"]);
      const wSvc: number = await cold.tabA.client.asyncCall("watchOpen", [rootH, true]);
      await cold.tabA.client.asyncCall(
        "writeFile",
        ["/w/two.txt", false, false],
        new TextEncoder().encode("2"),
      );
      await lapse();
      alwaysLate = true;
      const lateDrain = await cold.tabA.client.asyncCall("watchDrain", []);
      expect(
        lateDrain.entries.some(
          (e: { id: number; batch?: { kind: string } }) =>
            e.id === wSvc && e.batch?.kind === "overflow",
        ),
      ).toBe(true);
      alwaysLate = false;
      // Once the lease recovers, the same watch (wSvc) still delivers events (not permanently overflowed)!
      await cold.tabA.backend.renewLeaseNow();
      await cold.tabA.client.asyncCall(
        "writeFile",
        ["/w/three.txt", false, false],
        new TextEncoder().encode("3"),
      );
      const recovered = await cold.tabA.client.asyncCall("watchDrain", []);
      const entry = recovered.entries.find((e: { id: number }) => e.id === wSvc);
      expect(entry?.batch?.kind).toBe("events");
      expect(
        entry?.batch?.events.some((e: { name: string | null }) => e.name === "w/three.txt"),
      ).toBe(true);
      await cold.tabA.client.asyncCall("watchClose", [wSvc]);
      await guestC.call({ cmd: "close", id: wC });
    } finally {
      alwaysLate = false;
      slowChecks = 0;
      await guestC.dispose();
      await cold.tabA.close();
      URL.revokeObjectURL(workerUrl);
    }
  }, 15000);

  test("Peer lookup enforces directory read permissions (0o100 -> EACCES)", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-lookup-perm-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      await tabA.client.asyncCall("mkdirp", ["/restricted"]);
      await tabA.client.asyncCall(
        "writeFile",
        ["/restricted/secret.txt", false, false],
        new TextEncoder().encode("hi"),
      );
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      const dir = await tabA.client.asyncCall("resolve", [rootA, "restricted", true]);
      await tabA.client.asyncCall("setMode", [dir.node, 0o100, BigInt(Date.now()) * 1_000_000n]);

      const errA = await tabA.client.asyncCall("lookup", ["/restricted"]).then(
        () => undefined,
        (e) => e,
      );
      expect(errA).toMatchObject({ errno: 2 });
      const errB = await tabB.client.asyncCall("lookup", ["/restricted"]).then(
        () => undefined,
        (e) => e,
      );
      expect(errB).toMatchObject({ errno: 2 });
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("frozen recoverLock contender is broken after recoverTimeoutMs so another Peer recovers", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-recover-steal-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/data.txt", false, false],
        new TextEncoder().encode("ok"),
      );
      await tabA.client.asyncCall("flush", []);

      // Hold recoverLock with a frozen third client!
      const scope = multitabScope("indexeddb", name);
      const recoverName = `waffle:multitab:v2:recover:${scope}`;
      const frozenLocks = broker.forClient("frozen-contender");
      const holdForever = Promise.withResolvers<void>();
      void frozenLocks
        .request(recoverName, { mode: "exclusive" }, () => holdForever.promise)
        .catch(() => {});
      await waitUntil(() => broker.hasLock(recoverName), 1000, "recoverLock held");

      // Freeze Host A (keep its storageLock + attach-claim held in broker, stop its broadcasts!)
      hub.killOwner("tab-A");
      // Peer B must break the frozen recoverLock after recoverTimeoutMs and promote to Host!
      await waitUntil(
        () => tabB.backend.currentRole === "host",
        4000,
        "tabB broke frozen recoverLock",
      );
      const out: Uint8Array = await tabB.client.asyncCall("readFile", ["/data.txt"]);
      expect(new TextDecoder().decode(out)).toBe("ok");
      holdForever.resolve();
    } finally {
      await tabB.close();
      await tabA.close().catch(() => {});
    }
  });

  test("cancelled readIndexedDBEpochMetadata closes late-arriving IDBDatabase connection", async () => {
    const controller = new AbortController();
    let closeCount = 0;
    const req: {
      result?: IDBDatabase;
      onsuccess?: () => void;
      onerror?: () => void;
      onupgradeneeded?: () => void;
      onblocked?: () => void;
    } = {};
    const fakeFactory = {
      open: () => req,
    } as unknown as IDBFactory;

    const pending = readIndexedDBEpochMetadata("late-close-db", {
      indexedDB: fakeFactory,
      signal: controller.signal,
    });
    controller.abort(new DOMException("aborted", "AbortError"));
    await expect(pending).rejects.toThrow();

    // Deliver late onsuccess AFTER abort -> must immediately close the database!
    req.result = {
      close() {
        closeCount++;
      },
    } as unknown as IDBDatabase;
    req.onsuccess?.();
    expect(closeCount).toBe(1);
  });

  test("credit-waiter unsent write resumes on session reset and rejects with EIO on terminal Host failure", async () => {
    // Part A: session reset replays unsent credit-waiter write cleanly!
    {
      const broker = new MockLockBroker();
      const hub = new MockBroadcastHub();
      const store = new MockSharedStore();
      const name = `ws-credit-reset-${crypto.randomUUID()}`;
      const gate = Promise.withResolvers<void>();
      let paused = 0;

      const tabA = await openTab(broker, hub, store, {
        clientId: "tab-A",
        name,
        hooks: {
          async beforeHostReplyPublish(op) {
            if (op === "readFile" && paused < 4) {
              paused++;
              await gate.promise;
            }
          },
        },
      });
      const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
      try {
        await tabA.client.asyncCall(
          "writeFile",
          ["/seed.txt", false, false],
          new TextEncoder().encode("s"),
        );
        // Saturate all 4 peer frame credits with paused concurrent readFile calls!
        const reads = Array.from({ length: 4 }, () =>
          Promise.resolve(tabB.backend.execute("readFile", ["/seed.txt"], new Uint8Array())),
        );
        await waitUntil(() => paused === 4, 2000, "4 credits saturated");

        // 5th operation (unsent writeFile) parks in reservePeerCredits!
        const parkedWrite = Promise.resolve(
          tabB.backend.execute(
            "writeFile",
            ["/from-credit-waiter.txt", false, false],
            new TextEncoder().encode("resumed"),
          ),
        );
        // Let parkedWrite reach reservePeerCredits before closing Host A!
        await new Promise((r) => setTimeout(r, 20));
        // Trigger graceful Host close -> failover -> unsent parked write resumes and succeeds!
        gate.resolve();
        await tabA.close();
        await Promise.all(reads);
        await parkedWrite;
        const text = new TextDecoder().decode(
          await tabB.client.asyncCall("readFile", ["/from-credit-waiter.txt"]),
        );
        expect(text).toBe("resumed");
      } finally {
        gate.resolve();
        await tabB.close();
        await tabA.close();
      }
    }

    // Part B: terminal Host failure rejects parked credit-waiter with EIO (29)!
    await verifyTerminalCreditWaiter({ prefix: "ws-credit-eio", forceResetBeforeFail: false });
  });

  async function verifyTerminalCreditWaiter(opts: {
    prefix: string;
    forceResetBeforeFail: boolean;
  }): Promise<void> {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `${opts.prefix}-${crypto.randomUUID()}`;
    const gate = Promise.withResolvers<void>();
    let paused = 0;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeHostReplyPublish(op) {
          if (op === "readFile" && paused < 4) {
            paused++;
            await gate.promise;
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/seed.txt", false, false],
        new TextEncoder().encode("s"),
      );
      const reads: Promise<unknown>[] = [];
      for (let i = 0; i < 4; i++) {
        reads.push(
          Promise.resolve(tabB.backend.execute("readFile", ["/seed.txt"], new Uint8Array())).catch(
            (e) => e,
          ),
        );
      }
      await waitUntil(() => paused === 4, 2000, "4 credits saturated");

      const parkedWrite = Promise.resolve(
        tabB.backend.execute(
          "writeFile",
          ["/parked-fail.txt", false, false],
          new TextEncoder().encode("x"),
        ),
      );
      const parkedOutcome = parkedWrite.then(
        () => ({ ok: true }),
        (err) => err,
      );
      await new Promise((r) => setTimeout(r, 20));
      if (opts.forceResetBeforeFail) {
        const dropAttach = (msg: any) => msg?.kind !== "attached";
        (tabA.backend as any).hooks.onPeerSend = (_peerId: string, msg: any) => dropAttach(msg);
        (tabB.backend as any).triggerPeerSessionReset("forced-reset");
        await new Promise((r) => setTimeout(r, 25));
      }
      store.flushFault = { terminal: new Error("terminal opfs fail") };
      await expect(tabA.client.asyncCall("flush", [])).rejects.toThrow();
      gate.resolve();

      expect(await parkedOutcome).toMatchObject({ errno: 29 });
      // A fresh write issued while Peer is in failover after host-failed must also reject with EIO (29)!
      const lateWrite = Promise.resolve(
        tabB.backend.execute(
          "writeFile",
          ["/after-host-failed.txt", false, false],
          new TextEncoder().encode("late"),
        ),
      );
      const lateErr = await lateWrite.then(
        () => undefined,
        (err) => err,
      );
      expect(lateErr).toMatchObject({ errno: 29 });
      await Promise.all(reads);
    } finally {
      gate.resolve();
      await tabB.close();
      hub.killOwner("tab-A");
      await tabA.close().catch(() => {});
    }
  }

  test("attachSocketScope and bindSocket return ENOTSUP (58) on attach backend", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-sockets-enotsup-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const extraConn = createFilesystemConnection();
    try {
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      expect(() =>
        tabA.service.attachSocketScope(tabA.connection.client, rootA, extraConn.server),
      ).toThrow(/58/);
      const bindErr = await tabA.client.asyncCall("bindSocket", [rootA, "s"]).then(
        () => undefined,
        (e) => e,
      );
      expect(bindErr).toMatchObject({ errno: 58 });
    } finally {
      extraConn.client.port.close();
      extraConn.server.port.close();
      await tabA.close();
    }
  });

  test("chunked upload keeps hostUsedUploadBytes accounted across Host prepare() and execute()", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-upload-live-budget-${crypto.randomUUID()}`;

    const seed = await openTab(broker, hub, store, { clientId: "seed", name });
    await seed.client.asyncCall(
      "writeFile",
      ["/target.bin", false, false],
      new TextEncoder().encode("initial-cold"),
    );
    await seed.client.asyncCall("flush", []);
    await seed.close();

    const readEntered = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    store.beforeRead = async () => {
      readEntered.resolve();
      await releaseRead.promise;
    };

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      const payload = new Uint8Array(1_200_000);
      payload.fill(0x5a);
      // Append to a cold file so Host's persistent.prepare("writeFile", ...) hydrates asynchronously!
      const writePromise = tabB.client.asyncCall(
        "writeFile",
        ["/target.bin", true, false],
        payload,
      );
      await readEntered.promise;
      // While Host is paused inside prepare(), the 1.2 MiB upload buffer is STILL live and MUST stay charged!
      expect(tabA.backend.resources().multitabHostUsedUploadBytes).toBe(payload.byteLength);
      releaseRead.resolve();
      await writePromise;
      expect(tabA.backend.resources().multitabHostUsedUploadBytes).toBe(0);
    } finally {
      store.beforeRead = undefined;
      releaseRead.resolve();
      await tabB.close();
      await tabA.close();
    }
  });

  test("shutdown joining cooperative step-down preserves recoverable checkpoint failure with released: true", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-coop-dispose-ckpt-${crypto.randomUUID()}`;

    const flushEntered = Promise.withResolvers<void>();
    const releaseFlush = Promise.withResolvers<void>();
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeCooperativeFlush() {
          flushEntered.resolve();
          await releaseFlush.promise;
        },
      },
    });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/dirty.txt", false, false],
        new TextEncoder().encode("pending-ckpt"),
      );
      store.flushFault = {
        failOnce: new Error("recoverable cooperative checkpoint failure"),
      };

      // Trigger cooperative-step-down while flush is paused!
      const probeCh = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "external-opfs",
      );
      probeCh.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tabA.backend.attemptId!,
        targetTerm: tabA.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);
      await flushEntered.promise;

      // Now call shutdown() while cooperative step-down is paused inside flush!
      tabA.client.dispose();
      const shutdownPromise = tabA.service.shutdown();
      releaseFlush.resolve();

      const caught = await shutdownPromise.then(
        () => undefined,
        (err) => err,
      );
      expect(caught).toBeDefined();
      expect(caught.released).toBe(true);
      expect(String(caught.message)).toContain("recoverable cooperative checkpoint failure");
      expect(broker.heldNames()).toEqual([]);
      probeCh.close();
    } finally {
      releaseFlush.resolve();
      tabA.client.dispose();
      tabA.connection.client.port.close();
      tabA.connection.server.port.close();
    }
  });

  async function openCustomOpfsTab(
    broker: MockLockBroker,
    hub: MockBroadcastHub,
    name: string,
    openStorage: ReturnType<MockSharedStore["createOpener"]>,
  ) {
    const conn = createFilesystemConnection();
    const backend = await MultiTabBackend.open({
      implementation: "opfs-memory",
      name,
      sharedRoot: {
        shared: conn.server.shared,
        maxBytes: conn.server.maxBytes,
        segments: conn.server.segments,
      },
      locks: broker.forClient("tab-A"),
      createChannel: (chName) => hub.create(chName, "tab-A"),
      openStorage,
      timings: FAST_TIMINGS,
    });
    const service = new FilesystemService(backend);
    service.connect(conn.server);
    const client = new FilesystemClient(conn.client);
    return { conn, backend, service, client };
  }

  test("shutdown joining cooperative step-down final close checkpoint preserves error with released: true", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-coop-final-close-ckpt-${crypto.randomUUID()}`;

    const closeFlushEntered = Promise.withResolvers<void>();
    const releaseCloseFlush = Promise.withResolvers<void>();
    const baseOpener = store.createOpener(broker, "tab-A", "opfs-memory");
    let flushCalls = 0;

    const wrapFlush = (storage: StorageBackend) => {
      const origFlush = storage.flush.bind(storage);
      storage.flush = async (keys) => {
        flushCalls++;
        if (flushCalls === 3) {
          closeFlushEntered.resolve();
          await releaseCloseFlush.promise;
          throw new Error("final cooperative checkpoint failure");
        }
        return origFlush(keys);
      };
      return storage;
    };

    const tab = await openCustomOpfsTab(broker, hub, name, async (impl, wsName, opts) =>
      wrapFlush(await baseOpener(impl, wsName, opts)),
    );
    try {
      await tab.client.asyncCall(
        "writeFile",
        ["/dirty.txt", false, false],
        new TextEncoder().encode("pending-final-close"),
      );
      const probeCh = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "external-opfs",
      );
      probeCh.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tab.backend.attemptId!,
        targetTerm: tab.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);
      await closeFlushEntered.promise;

      // Start shutdown AFTER effectiveDispose was initially false (inside final persistent.close()!)
      tab.client.dispose();
      const shutdownPromise = tab.service.shutdown();
      releaseCloseFlush.resolve();

      const caught = await shutdownPromise.then(
        () => undefined,
        (err) => err,
      );
      expect(caught).toBeDefined();
      expect(caught.released).toBe(true);
      expect(String(caught.message)).toContain("final cooperative checkpoint failure");
      expect(broker.heldNames()).toEqual([]);
      probeCh.close();
    } finally {
      releaseCloseFlush.resolve();
      tab.client.dispose();
      await tab.service.shutdown().catch(() => {});
      tab.conn.client.port.close();
      tab.conn.server.port.close();
    }
  });

  test("shutdown joins former OPFS Host remount paused after reacquiring storage before activation", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-remount-join-${crypto.randomUUID()}`;

    const remountPaused = Promise.withResolvers<void>();
    const releaseRemount = Promise.withResolvers<void>();
    const baseOpener = store.createOpener(broker, "tab-A", "opfs-memory");
    let openCalls = 0;

    const tab = await openCustomOpfsTab(broker, hub, name, async (impl, wsName, opts) => {
      const storage = await baseOpener(impl, wsName, opts);
      openCalls++;
      if (openCalls === 2) {
        // Pause AFTER reacquiring OPFS storage and STRICTLY BEFORE activateMountedHost is entered!
        remountPaused.resolve();
        await releaseRemount.promise;
      }
      return storage;
    });
    try {
      // Trigger cooperative-step-down -> Host A releases OPFS, transitions to failover, and remounts!
      const probeCh = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "external-opfs",
      );
      probeCh.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tab.backend.attemptId!,
        targetTerm: tab.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);
      await remountPaused.promise;
      expect(broker.hasLock(storageLockNameFor("opfs-memory", name))).toBe(true);

      let shutdownDone = false;
      tab.client.dispose();
      const shutdownPromise = tab.service.shutdown().then(() => {
        shutdownDone = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      // Shutdown must NOT settle before remount rollback finishes!
      expect(shutdownDone).toBe(false);

      releaseRemount.resolve();
      await shutdownPromise;
      expect(shutdownDone).toBe(true);
      expect(broker.heldNames()).toEqual([]);
      probeCh.close();
    } finally {
      releaseRemount.resolve();
      tab.client.dispose();
      await tab.service.shutdown().catch(() => {});
      tab.conn.client.port.close();
      tab.conn.server.port.close();
    }
  });

  test("chunk-get renews a lapsed lease on the same Host and reclaims download reservation when the term actually ends", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-chunk-get-lease-${crypto.randomUUID()}`;

    const chunkPaused = Promise.withResolvers<void>();
    const releaseChunk = Promise.withResolvers<void>();
    let pauseChunkGets = 1;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      timings: { leaseDurationMs: 90, leaseRenewMs: 5000 },
      hooks: {
        async beforeHostReplyPublish(op) {
          if (op === "chunk-get" && pauseChunkGets > 0) {
            pauseChunkGets--;
            chunkPaused.resolve();
            await releaseChunk.promise;
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      const payload = new Uint8Array(1_048_577);
      payload.fill(0x33);
      await tabA.client.asyncCall("writeFile", ["/big.bin", false, false], payload);

      const readPromise = tabB.client.asyncCall("readFile", ["/big.bin"]);
      await chunkPaused.promise;
      // Let Host A's lease lapse while still owning its locks -> chunk-get renews and succeeds!
      await new Promise((r) => setTimeout(r, 120));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      releaseChunk.resolve();

      const out: Uint8Array = await readPromise;
      expect(out.byteLength).toBe(payload.byteLength);
      expect(tabA.backend.resources().multitabHostUsedDownloadBytes).toBe(0);
    } finally {
      releaseChunk.resolve();
      await tabB.close();
      await tabA.close();
    }

    // Separate scenario: Host term actually ends (storage epoch stolen) while chunk-get is paused ->
    // Host MUST reject without publishing and reclaim the full 1,048,577-byte reservation!
    const broker2 = new MockLockBroker();
    const hub2 = new MockBroadcastHub();
    const store2 = new MockSharedStore();
    const name2 = `ws-chunk-get-fenced-${crypto.randomUUID()}`;
    const fencedPaused = Promise.withResolvers<void>();
    const releaseFenced = Promise.withResolvers<void>();
    let sawFenced = false;
    const host2 = await openTab(broker2, hub2, store2, {
      clientId: "tab-A2",
      name: name2,
      timings: { leaseDurationMs: 90, leaseRenewMs: 5000 },
      hooks: {
        async beforeHostReplyPublish(op) {
          if (op === "chunk-get" && !sawFenced) {
            sawFenced = true;
            fencedPaused.resolve();
            await releaseFenced.promise;
          }
        },
      },
    });
    const peer2 = await openTab(broker2, hub2, store2, { clientId: "tab-B2", name: name2 });
    try {
      const payload = new Uint8Array(1_048_577);
      payload.fill(0x44);
      await host2.client.asyncCall("writeFile", ["/big2.bin", false, false], payload);
      const readOutcome = peer2.client.asyncCall("readFile", ["/big2.bin"]).then(
        (v) => ({ ok: true, value: v }),
        (err) => err,
      );
      await fencedPaused.promise;
      // Advance storage epoch so renewal fails (term genuinely lost), then let lease expire.
      store2.epoch += 1;
      store2.lastExclusiveEpoch = store2.epoch;
      await new Promise((r) => setTimeout(r, 120));
      releaseFenced.resolve();
      expect(await readOutcome).toMatchObject({ errno: 11 });
      expect(host2.backend.resources().multitabHostUsedDownloadBytes).toBe(0);
    } finally {
      releaseFenced.resolve();
      await peer2.close();
      await host2.close();
    }
  });

  test("Peer reads, writes, statPath, and flush renew a lapsed Host lease instead of failing with ECANCELED", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-peer-lapsed-lease-${crypto.randomUUID()}`;

    const host = await openTab(broker, hub, store, {
      clientId: "tab-host",
      name,
      timings: { leaseDurationMs: 80, leaseRenewMs: 5000, waitPollMs: 10 },
    });
    const peer = await openTab(broker, hub, store, { clientId: "tab-peer", name });
    try {
      await host.client.asyncCall(
        "writeFile",
        ["/seed.txt", false, false],
        new TextEncoder().encode("hello-peer"),
      );
      // Let Host's lease lapse while Host still holds all its locks.
      await new Promise((r) => setTimeout(r, 110));
      expect(host.backend.isLeaseValid()).toBe(false);

      // Peer readFile, statPath, lookup, listFiles, writeFile, and flush must all renew and succeed.
      const readBytes: Uint8Array = await peer.client.asyncCall("readFile", ["/seed.txt"]);
      expect(new TextDecoder().decode(readBytes)).toBe("hello-peer");

      await new Promise((r) => setTimeout(r, 110));
      expect(host.backend.isLeaseValid()).toBe(false);
      const st = (await peer.client.asyncCall("statPath", ["/seed.txt", true])) as {
        kind: string;
        size: number;
      };
      expect(st).toMatchObject({ kind: "file", size: 10 });

      await new Promise((r) => setTimeout(r, 110));
      expect(host.backend.isLeaseValid()).toBe(false);
      await peer.client.asyncCall(
        "writeFile",
        ["/from-peer.txt", false, false],
        new TextEncoder().encode("peer-wrote"),
      );
      // Let Host's lease lapse again so flush() itself exercises lapsed-lease renewal.
      await new Promise((r) => setTimeout(r, 110));
      expect(host.backend.isLeaseValid()).toBe(false);
      await peer.client.asyncCall("flush", []);

      const verify: Uint8Array = await host.client.asyncCall("readFile", ["/from-peer.txt"]);
      expect(new TextDecoder().decode(verify)).toBe("peer-wrote");
      const missing = await peer.client.asyncCall("statPath", ["/missing.txt", true]);
      expect(missing).toBeUndefined();
    } finally {
      await peer.close();
      await host.close();
    }
  });

  test("terminal Host failure racing Peer reply publication never publishes ok: true after host-failed and cancels armed checkpoint timer", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-peer-reply-race-${crypto.randomUUID()}`;
    let injectRace = false;
    let timerWasArmedBeforeFailure = false;
    const failureFired = Promise.withResolvers<void>();
    const hostRef: { current?: Awaited<ReturnType<typeof openTab>> } = {};
    const observedFrames: Array<{ kind: string; ok?: unknown }> = [];
    const recordFrame = (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const kind = Reflect.get(msg, "kind");
      if (kind !== "host-failed" && kind !== "res") return;
      observedFrames.push({ kind, ok: Reflect.get(msg, "ok") });
    };
    const fireTerminalFailure = () => {
      const backend = hostRef.current!.backend as unknown as {
        enterTerminalStorageFailure(reason: unknown): void;
      };
      backend.enterTerminalStorageFailure(new Error("injected fence race"));
      failureFired.resolve();
    };
    const queueFailureAfterCheck = () => {
      queueMicrotask(fireTerminalFailure);
    };

    const host = await openTab(broker, hub, store, {
      clientId: "tab-host",
      name,
      hooks: {
        beforeHostReplyPublish(op) {
          if (!injectRace || op !== "writeFile") return;
          injectRace = false;
          const backend = hostRef.current!.backend as unknown as {
            persistent?: { timer?: unknown; stopped?: boolean };
          };
          timerWasArmedBeforeFailure = backend.persistent?.timer !== undefined;
          // Queue two microtasks so failure runs right AFTER the synchronous authority check:
          // microtask 1 runs before `await beforeHostReplyPublish` resumes, microtask 2 lands
          // right after `ensurePeerLeaseAndPublish` (or in the old async-gap bug, between
          // `await ensurePeerLease()` and `reply({ ok: true })`).
          queueMicrotask(queueFailureAfterCheck);
        },
      },
    });
    hostRef.current = host;
    const peer = await openTab(broker, hub, store, { clientId: "tab-peer", name });
    try {
      const origInterceptor = hub.interceptor;
      hub.interceptor = (ch, sender, msg) => {
        recordFrame(msg);
        return origInterceptor?.(ch, sender, msg);
      };
      injectRace = true;
      await peer.client.asyncCall(
        "writeFile",
        ["/raced.txt", false, false],
        new TextEncoder().encode("must-not-ack-after-fence"),
      );
      await failureFired.promise;
      // Drain any trailing microtasks that an async-gap reply would have used.
      await Promise.resolve();
      await Promise.resolve();

      // Prove the checkpoint timer was armed by writeFile and cancelled by terminal failure.
      expect(timerWasArmedBeforeFailure).toBe(true);
      const persistent = (
        host.backend as unknown as {
          persistent?: { timer?: unknown; stopped?: boolean };
        }
      ).persistent;
      expect(persistent?.timer).toBeUndefined();
      expect(persistent?.stopped).toBe(true);

      // Prove failure landed after the synchronous authority check and no ok: true followed host-failed.
      const failedIndex = observedFrames.findIndex((f) => f.kind === "host-failed");
      const okIndex = observedFrames.findIndex((f) => f.kind === "res" && f.ok === true);
      expect(failedIndex).toBeGreaterThan(0);
      expect(okIndex).toBeGreaterThanOrEqual(0);
      expect(okIndex).toBeLessThan(failedIndex);
      const okAfterFailed = observedFrames
        .slice(failedIndex + 1)
        .filter((f) => f.kind === "res" && f.ok === true);
      expect(okAfterFailed).toEqual([]);
    } finally {
      hub.interceptor = undefined;
      await peer.close().catch(() => {});
      await host.close().catch(() => {});
    }
  });

  function waitUntilSignalAborted(sig?: AbortSignal): Promise<never> {
    return new Promise<never>((_resolve, reject) => {
      if (sig?.aborted) {
        reject(sig.reason ?? new DOMException("aborted", "AbortError"));
        return;
      }
      sig?.addEventListener(
        "abort",
        () => reject(sig.reason ?? new DOMException("aborted", "AbortError")),
        { once: true },
      );
    });
  }

  test("former Host recovers cleanly when replacement Host dies mid-rebind", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-rebind-death-${crypto.randomUUID()}`;

    const rebindEntered = Promise.withResolvers<void>();
    const holdRebind = Promise.withResolvers<void>();
    let sawRebind = false;
    let tabAOpenCalls = 0;
    const baseOpenerA = store.createOpener(broker, "tab-A", "opfs-memory");

    const tabA = await openCustomOpfsTab(broker, hub, name, async (impl, wsName, opts) => {
      tabAOpenCalls++;
      // On remount #2, yield OPFS so Tab B deterministically becomes replacement Host and Tab A attaches & sends __rebind!
      if (tabAOpenCalls === 2) {
        await waitUntilSignalAborted(opts.signal);
      }
      return baseOpenerA(impl, wsName, opts);
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
      hooks: {
        async beforeHostReplyPublish(op) {
          if (op === "__rebind" && !sawRebind) {
            sawRebind = true;
            rebindEntered.resolve();
            await holdRebind.promise;
          }
        },
      },
    });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/keep.txt", false, false],
        new TextEncoder().encode("alive"),
      );
      // Open a live handle on Host A so remounting onto replacement Host B executes __rebind!
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      expect(rootA).toBeGreaterThan(0);

      // Step down Host A cooperatively -> Tab B becomes replacement Host -> Tab A attaches & sends __rebind!
      const probeCh = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "external-opfs",
      );
      probeCh.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tabA.backend.attemptId!,
        targetTerm: tabA.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);
      await rebindEntered.promise;

      // Kill replacement Host B while Tab A's failover loop is blocked awaiting __rebind!
      hub.killOwner("tab-B");
      broker.crashClient("tab-B");

      // Tab A must invalidate the dead session, resume its existing failover loop, and promote to Host!
      await waitUntil(
        () => tabA.backend.currentRole === "host",
        4000,
        "tabA recovered after replacement Host died mid-rebind",
      );
      const out: Uint8Array = await tabA.client.asyncCall("readFile", ["/keep.txt"]);
      expect(new TextDecoder().decode(out)).toBe("alive");
      probeCh.close();
    } finally {
      holdRebind.resolve();
      tabA.client.dispose();
      await tabA.service.shutdown().catch(() => {});
      tabA.conn.client.port.close();
      tabA.conn.server.port.close();
      await tabB.close().catch(() => {});
    }
  });

  test("two consecutive lost __rebind replies recover on third session and drain queued work", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-two-lost-rebinds-${crypto.randomUUID()}`;

    let tabAOpenCalls = 0;
    let rebindCount = 0;
    const baseOpenerA = store.createOpener(broker, "tab-A", "opfs-memory");

    const tabA = await openCustomOpfsTab(broker, hub, name, async (impl, wsName, opts) => {
      tabAOpenCalls++;
      if (tabAOpenCalls === 2) await waitUntilSignalAborted(opts.signal);
      return baseOpenerA(impl, wsName, opts);
    });
    const rebindReqIds = new Set<number>();
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
      hooks: {
        beforeHostReplyPublish(op, reqId) {
          if (op === "__rebind" && reqId !== undefined && rebindCount < 2) {
            rebindCount++;
            rebindReqIds.add(reqId);
          }
        },
        onPeerSend(_peerId, msg) {
          if (msg.kind === "res" && rebindReqIds.delete(msg.reqId)) {
            return false; // drop the first two __rebind replies while heartbeats keep working!
          }
        },
      },
    });
    const probeCh = hub.create(
      `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
      "external-opfs",
    );
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/rebind-data.txt", false, false],
        new TextEncoder().encode("recovered-after-two-drops"),
      );
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      expect(rootA).toBeGreaterThan(0);

      probeCh.postMessage({
        kind: "cooperative-step-down",
        targetAttemptId: tabA.backend.attemptId!,
        targetTerm: tabA.backend.currentHostTerm.toString(16),
      } satisfies ControlMessage);

      await waitUntil(() => rebindCount === 2, 3000, "two __rebind replies dropped");
      // Queued filesystem work on former Host A must resume cleanly once 3rd rebind succeeds!
      const out: Uint8Array = await tabA.client.asyncCall("readFile", ["/rebind-data.txt"]);
      expect(new TextDecoder().decode(out)).toBe("recovered-after-two-drops");
      expect(tabA.backend.currentRole).toBe("peer");
      expect(tabB.backend.currentRole).toBe("host");
    } finally {
      probeCh.close();
      await tabB.close();
      tabA.client.dispose();
      await tabA.service.shutdown().catch(() => {});
      tabA.conn.client.port.close();
      tabA.conn.server.port.close();
    }
  });

  test("thawed IndexedDB fence-loss demotion recovers across two lost __rebind replies in exactly 3 sessions", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-idb-fenceloss-rebind-${crypto.randomUUID()}`;

    // Long lease timer on A so A remains in role==="host" until replacement Host B's host-ready arrives!
    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      timings: { leaseDurationMs: 60_000, leaseRenewMs: 60_000 },
    });
    const rebindReqIds = new Set<number>();
    const attachSessions = new Set<string>();
    let droppedRebinds = 0;

    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      hooks: {
        beforeHostReplyPublish(op, reqId) {
          if (op === "__rebind" && reqId !== undefined && droppedRebinds < 2) {
            droppedRebinds++;
            rebindReqIds.add(reqId);
          }
        },
        onPeerSend(_peerId, msg) {
          if (msg.kind === "attached") {
            attachSessions.add(msg.sessionId);
          }
          if (msg.kind === "res" && rebindReqIds.delete(msg.reqId)) {
            return false; // drop first two __rebind replies while heartbeats keep working!
          }
        },
      },
    });
    try {
      await tabA.client.asyncCall(
        "writeFile",
        ["/fence-rebind.txt", false, false],
        new TextEncoder().encode("idb-fence-recovered"),
      );
      await tabA.client.asyncCall("flush", []);
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      expect(rootA).toBeGreaterThan(0);

      // Mute Host A's outbound broadcasts AND hold B's automatic host-ready until we inject it!
      let muteA = true;
      hub.interceptor = (_ch, sender, msg) => {
        if (!muteA) return;
        if (sender.ownerTag === "tab-A") return false;
        if (msg && typeof msg === "object" && Reflect.get(msg, "kind") === "host-ready") {
          return false;
        }
      };
      await waitUntil(() => tabB.backend.currentRole === "host", 4000, "tabB promoted");
      // Confirm A has NOT yet detected fence loss via lease check; injected host-ready triggers it!
      expect(tabA.backend.currentRole).toBe("host");

      // Unmute Host A and deliver replacement Host B's host-ready to trigger executeFenceLoss(observedHostReady)!
      muteA = false;
      hub.interceptor = undefined;
      const ctrl = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("indexeddb", name)}`,
        "thaw",
      );
      try {
        ctrl.postMessage({
          kind: "host-ready",
          attemptId: tabB.backend.attemptId!,
          clientId: "tab-B",
          hostTerm: tabB.backend.currentHostTerm.toString(16),
          workspaceId: tabB.backend.workspaceId!,
          storageEpoch: store.epoch,
          lastExclusiveEpoch: store.lastExclusiveEpoch,
        } satisfies ControlMessage);

        await waitUntil(() => droppedRebinds === 2, 4000, "two fence-loss __rebind drops");
        const out: Uint8Array = await tabA.client.asyncCall("readFile", ["/fence-rebind.txt"]);
        expect(new TextDecoder().decode(out)).toBe("idb-fence-recovered");
        expect(tabA.backend.currentRole).toBe("peer");
        expect(tabB.backend.currentRole).toBe("host");
        expect(attachSessions.size).toBe(3);
      } finally {
        ctrl.close();
      }
    } finally {
      hub.interceptor = undefined;
      await tabA.close();
      await tabB.close();
    }
  });

  test("terminal Host failure rejects unsent write moved into peerFailoverQueue after session reset", async () => {
    await verifyTerminalCreditWaiter({
      prefix: "ws-failover-queue-eio",
      forceResetBeforeFail: true,
    });
  });

  test("listFiles enforces actual 32 MiB packed UTF-8 wire cap during traversal before restricted dirs", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-listfiles-wire-cap-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });
    try {
      // Each control char '\u0001' is 1 UTF-16 code unit but 6 JSON-escaped UTF-8 bytes ("\u0001").
      // 1,400 files * (4,000 * 6) = ~33.6 MiB actual wire bytes (> 32 MiB) vs ~5.6 MB UTF-16 length!
      const persistent = (tabA.backend as any).persistent;
      const escapedSegment = "\u0001".repeat(4000);
      for (let i = 0; i < 1400; i++) {
        persistent.fs.writeFile(`/a/${String(i).padStart(4, "0")}_${escapedSegment}`, "");
      }
      // Add a later restricted directory (0o100 -> EACCES) that MUST NOT be visited once 32 MiB trips!
      persistent.fs.mkdirp("/z-restricted");
      const rootHandle = persistent.fs.preopen("/");
      const zRes = persistent.fs.resolve(rootHandle, "z-restricted", true);
      persistent.fs.setMode(zRes.node!, 0o100);

      const err = await tabB.client.asyncCall("listFiles", ["/"]).then(
        () => undefined,
        (e) => e,
      );
      expect(err).toMatchObject({ errno: 22 });
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  test("stalled IndexedDB recovery opener enters waiting state after recoverTimeoutMs and cancels on dispose", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-stalled-idb-waiting-${crypto.randomUUID()}`;

    const tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
    const baseOpener = store.createOpener(broker, "tab-B", "indexeddb");
    const stealEntered = Promise.withResolvers<void>();
    const stallForever = Promise.withResolvers<void>();

    const waitForSignalAbort = (sig?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        if (sig?.aborted) {
          reject(sig.reason ?? new DOMException("aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => reject(sig.reason ?? new DOMException("aborted", "AbortError")),
          { once: true },
        );
        void stallForever.promise;
      });
    const openStalledStorage: typeof baseOpener = async (impl, wsName, opts) => {
      if (opts.whenBusy === "takeover") {
        stealEntered.resolve();
        await waitForSignalAbort(opts.signal);
      }
      return baseOpener(impl, wsName, opts);
    };

    const connB = createFilesystemConnection();
    const statesB: string[] = [];
    const backendB = await MultiTabBackend.open({
      implementation: "indexeddb",
      name,
      sharedRoot: {
        shared: connB.server.shared,
        maxBytes: connB.server.maxBytes,
        segments: connB.server.segments,
      },
      locks: broker.forClient("tab-B"),
      createChannel: (chName) => hub.create(chName, "tab-B"),
      openStorage: openStalledStorage,
      readEpochMetadata: async () => ({
        epoch: store.epoch,
        lastExclusiveEpoch: store.lastExclusiveEpoch,
      }),
      timings: FAST_TIMINGS,
      onState: (s) => statesB.push(s),
    });
    const serviceB = new FilesystemService(backendB);
    serviceB.connect(connB.server);
    const clientB = new FilesystemClient(connB.client);

    try {
      // Freeze Host A so Peer B initiates IndexedDB takeover recovery and stalls inside openStorage!
      hub.killOwner("tab-A");
      await stealEntered.promise;

      const recoverName = `waffle:multitab:v2:recover:${multitabScope("indexeddb", name)}`;
      // After recoverTimeoutMs, recoverLock must be released AND tab B must enter "waiting"!
      await waitUntil(() => statesB.includes("waiting"), 3000, "tabB entered waiting state");
      expect(broker.hasLock(recoverName)).toBe(false);

      // Disposing tab B while stalled in waiting must cancel cleanly and release all tab-B locks!
      clientB.dispose();
      await serviceB.shutdown();
      const snap = await broker.forClient("tab-B").query();
      expect((snap.held ?? []).filter((l) => l.clientId === "tab-B")).toEqual([]);
    } finally {
      stallForever.resolve();
      clientB.dispose();
      await serviceB.shutdown().catch(() => {});
      connB.client.port.close();
      connB.server.port.close();
      await tabA.close().catch(() => {});
    }
  });

  async function setupPausedFenceLossFixture(namePrefix: string) {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `${namePrefix}-${crypto.randomUUID()}`;
    const epochGate = Promise.withResolvers<void>();
    const epochCheckEntered = Promise.withResolvers<void>();
    let gateEpochRead = false;
    let ownershipLostA = false;

    const connA = createFilesystemConnection();
    const backendA = await MultiTabBackend.open({
      implementation: "indexeddb",
      name,
      sharedRoot: {
        shared: connA.server.shared,
        maxBytes: connA.server.maxBytes,
        segments: connA.server.segments,
      },
      locks: broker.forClient("tab-A"),
      createChannel: (chName) => hub.create(chName, "tab-A"),
      openStorage: store.createOpener(broker, "tab-A", "indexeddb"),
      readEpochMetadata: async () => {
        if (gateEpochRead) {
          gateEpochRead = false;
          epochCheckEntered.resolve();
          await epochGate.promise;
        }
        return { epoch: store.epoch, lastExclusiveEpoch: store.lastExclusiveEpoch };
      },
      timings: { ...FAST_TIMINGS, leaseDurationMs: 60_000, leaseRenewMs: 60_000 },
      onOwnershipLost: () => {
        ownershipLostA = true;
      },
    });
    const serviceA = new FilesystemService(backendA);
    serviceA.connect(connA.server);
    const clientA = new FilesystemClient(connA.client);
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "indexeddb",
    });

    const promoteBAndPauseFenceLoss = async (onBPromoted?: () => Promise<void>) => {
      let muteA = true;
      hub.interceptor = (_ch, sender, msg) => {
        if (!muteA) return;
        if (sender.ownerTag === "tab-A") return false;
        if (msg && typeof msg === "object" && Reflect.get(msg, "kind") === "host-ready") {
          return false;
        }
      };
      await waitUntil(() => tabB.backend.currentRole === "host", 4000, "tabB promoted to host");
      expect(backendA.currentRole).toBe("host");
      await onBPromoted?.();
      gateEpochRead = true;
      muteA = false;
      hub.interceptor = undefined;
      void backendA.renewLeaseNow();
      await epochCheckEntered.promise;
    };

    const waitForBackendExecute = (targetOp: string) => {
      const entered = Promise.withResolvers<void>();
      const origExecute = backendA.execute.bind(backendA);
      backendA.execute = ((
        op: string,
        args: any[],
        data: Uint8Array,
        cancelled?: () => boolean,
      ) => {
        if (op === targetOp) entered.resolve();
        return origExecute(op, args, data, cancelled);
      }) as typeof backendA.execute;
      return entered.promise;
    };

    const cleanup = async () => {
      hub.interceptor = undefined;
      epochGate.resolve();
      clientA.dispose();
      await serviceA.shutdown().catch(() => {});
      connA.client.port.close();
      connA.server.port.close();
      await tabB.close();
    };

    return {
      hub,
      backendA,
      serviceA,
      clientA,
      tabB,
      epochGate,
      hasOwnershipLostA: () => ownershipLostA,
      promoteBAndPauseFenceLoss,
      waitForBackendExecute,
      cleanup,
    };
  }

  test("operations and watchOpen arriving during in-flight fence-loss demotion wait, rebind, and route to replacement Host", async () => {
    const f = await setupPausedFenceLossFixture("ws-fence-inflight-read");
    try {
      const rootA: number = await f.clientA.asyncCall("preopen", ["/"]);
      expect(rootA).toBeGreaterThan(0);

      await f.promoteBAndPauseFenceLoss(async () => {
        await f.tabB.client.asyncCall(
          "writeFile",
          ["/after-steal.txt", false, false],
          new TextEncoder().encode("from-B"),
        );
      });

      const readEntered = f.waitForBackendExecute("readFile");
      const readDuringDemotion = f.clientA.asyncCall("readFile", ["/after-steal.txt"]);
      await readEntered;

      // Also call watchOpen directly on A's live root handle during paused fenceLossInFlight (one live, one cancelled)!
      let watchCancelled = false;
      const cancelledWatch = Promise.resolve(
        f.backendA.watchOpen(77, rootA, false, () => watchCancelled),
      ).then(
        () => undefined,
        (e) => e,
      );
      const liveWatchPromise = Promise.resolve(f.backendA.watchOpen(88, rootA, false, () => false));

      // Cancel the first watch BEFORE releasing epochGate -> must reject promptly with ECANCELED (11)!
      watchCancelled = true;
      expect(await cancelledWatch).toMatchObject({ errno: 11 });

      // Release executeFenceLoss so A demotes cleanly to Peer, attaches to B, and rebinds rootA!
      f.epochGate.resolve();

      const data: Uint8Array = await readDuringDemotion;
      expect(new TextDecoder().decode(data)).toBe("from-B");
      const watchId = await liveWatchPromise;
      expect(watchId).toBeGreaterThan(0);
      f.backendA.watchClose(88, watchId);
      expect(f.hasOwnershipLostA()).toBe(false);
      expect(f.backendA.currentRole).toBe("peer");
      expect(f.tabB.backend.currentRole).toBe("host");
    } finally {
      await f.cleanup();
    }
  });

  test("disposal settles operations and flush awaiting in-flight fence-loss immediately with ECANCELED without stalling drain", async () => {
    // 1. In-flight readFile awaiting fence-loss via FilesystemService
    const f1 = await setupPausedFenceLossFixture("ws-fence-dispose-read");
    try {
      await f1.promoteBAndPauseFenceLoss();
      const readEntered = f1.waitForBackendExecute("readFile");
      const readPromise = f1.clientA.asyncCall("readFile", ["/missing.txt"]).then(
        () => undefined,
        (e) => e,
      );
      await readEntered;

      f1.serviceA.beginDispose();
      const shutdown1 = f1.serviceA.shutdown();
      expect(await readPromise).toMatchObject({ errno: 11 });
      f1.epochGate.resolve();
      await shutdown1;
    } finally {
      await f1.cleanup();
    }

    // 2. In-flight flush awaiting fence-loss via FilesystemService (must NOT poison shutdown!)
    const f2 = await setupPausedFenceLossFixture("ws-fence-dispose-flush");
    try {
      await f2.promoteBAndPauseFenceLoss();
      const flushEntered = Promise.withResolvers<void>();
      const origFlush = f2.backendA.flush.bind(f2.backendA);
      f2.backendA.flush = ((target?: number | string) => {
        flushEntered.resolve();
        return origFlush(target);
      }) as typeof f2.backendA.flush;
      const flushPromise = f2.clientA.asyncCall("flush", []).then(
        () => undefined,
        (e) => e,
      );
      await flushEntered.promise;

      f2.serviceA.beginDispose();
      const shutdown2 = f2.serviceA.shutdown();
      expect(await flushPromise).toMatchObject({ errno: 11 });
      f2.epochGate.resolve();
      await shutdown2;
    } finally {
      await f2.cleanup();
    }
  });

  test("watchOpen waiting in failover wakes and rejects with EIO on host-failed; expired-lease watchRead aborts immediately on dispose", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-watch-hostfailed-and-renew-abort-${crypto.randomUUID()}`;

    const leasePause = Promise.withResolvers<void>();
    const leasePaused = Promise.withResolvers<void>();
    let pauseNextLeaseCheck = false;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      implementation: "opfs-memory",
      timings: { leaseDurationMs: 250, leaseRenewMs: 60_000 },
      hooks: {
        async beforeLeaseCheck() {
          if (pauseNextLeaseCheck) {
            pauseNextLeaseCheck = false;
            leasePaused.resolve();
            await leasePause.promise;
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, {
      clientId: "tab-B",
      name,
      implementation: "opfs-memory",
    });

    try {
      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      const rootB: number = await tabB.client.asyncCall("preopen", ["/"]);
      const watchIdA: number = await tabA.client.asyncCall("watchOpen", [rootA, false]);

      // 1. Peer B enters failover and starts watchOpen while disconnected -> Host A fails terminally -> watchOpen rejects with EIO (29)!
      let dropPeerTraffic = true;
      hub.interceptor = (ch) => {
        if (dropPeerTraffic && ch.includes(":peer:")) return false;
      };
      await waitUntil(() => tabB.backend.currentRole === "failover", 4000, "tabB entered failover");
      const watchOpenOnB = Promise.resolve(
        tabB.backend.watchOpen(99, rootB, false, () => false),
      ).then(
        () => undefined,
        (e) => e,
      );
      dropPeerTraffic = false;
      hub.interceptor = undefined;

      // Broadcast host-failed to wake B's waiting watchOpen immediately with EIO (29) without spinning!
      const ctrl = hub.create(
        `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
        "fault",
      );
      try {
        ctrl.postMessage({
          kind: "host-failed",
          attemptId: tabA.backend.attemptId!,
          clientId: "tab-A",
          hostTerm: tabA.backend.currentHostTerm.toString(16),
          workspaceId: tabA.backend.workspaceId!,
          message: "injected terminal failure",
        } satisfies ControlMessage);
      } finally {
        ctrl.close();
      }
      expect(await watchOpenOnB).toMatchObject({ errno: 29 });

      // 2. Expired-lease watchRead on Host A paused in renewLeaseNow must abort immediately on beginDispose() without stalling shutdown!
      await new Promise((r) => setTimeout(r, 300));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      pauseNextLeaseCheck = true;
      const watchReadA = tabA.client.asyncCall("watchRead", [watchIdA]).then(
        () => undefined,
        (e) => e,
      );
      await leasePaused.promise;

      tabA.service.beginDispose();
      const shutdownA = tabA.service.shutdown();
      expect(await watchReadA).toMatchObject({ errno: 11 });
      leasePause.resolve();
      await shutdownA;
    } finally {
      hub.interceptor = undefined;
      leasePause.resolve();
      await tabB.close();
      await tabA.close();
    }
  });

  test("expired-lease readdirPage with continuation cookie rejects with EBADF across fence-loss failover", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-fence-stale-cookie-${crypto.randomUUID()}`;

    const leasePause = Promise.withResolvers<void>();
    const leasePaused = Promise.withResolvers<void>();
    let pauseNextLeaseCheck = false;

    const tabA = await openTab(broker, hub, store, {
      clientId: "tab-A",
      name,
      timings: { leaseDurationMs: 250, leaseRenewMs: 60_000 },
      hooks: {
        async beforeLeaseCheck() {
          if (pauseNextLeaseCheck) {
            pauseNextLeaseCheck = false;
            leasePaused.resolve();
            await leasePause.promise;
          }
        },
      },
    });
    const tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });

    try {
      for (let i = 0; i < 6; i++) {
        await tabA.client.asyncCall(
          "writeFile",
          [`/f${i}.txt`, false, false],
          new TextEncoder().encode(`v${i}`),
        );
      }
      await tabA.client.asyncCall("flush", []);

      const rootA: number = await tabA.client.asyncCall("preopen", ["/"]);
      const page1: Uint8Array = await tabA.client.asyncCall("readdirPage", [rootA, 0n, 160]);
      // Walk WASI dirent headers in page 1 to extract a real tagged continuation cookie (>= 3n in low 48 bits)!
      const view = new DataView(page1.buffer, page1.byteOffset, page1.byteLength);
      let cursor = 0;
      let continuationCookie = 0n;
      while (cursor + 24 <= page1.byteLength) {
        const nextCookie = view.getBigUint64(cursor, true);
        const nameLen = view.getUint32(cursor + 16, true);
        if (cursor + 24 + nameLen > page1.byteLength) break;
        continuationCookie = nextCookie;
        cursor += 24 + nameLen;
      }
      expect(continuationCookie & ((1n << 48n) - 1n)).toBeGreaterThanOrEqual(3n);

      // Let Host A's lease expire, then pause its next lease renewal while Peer B steals and becomes Host!
      await new Promise((r) => setTimeout(r, 300));
      expect(tabA.backend.isLeaseValid()).toBe(false);
      pauseNextLeaseCheck = true;

      // Issue continuation readdirPage on expired-lease Host A -> enters renewLeaseNow and pauses!
      const page2Promise = tabA.client
        .asyncCall("readdirPage", [rootA, continuationCookie, 80])
        .then(
          () => undefined,
          (e) => e,
        );
      await leasePaused.promise;

      // Mute Host A so Peer B steals IndexedDB and promotes, then deliver B's host-ready so A attaches as Peer!
      let muteA = true;
      hub.interceptor = (_ch, sender) => {
        if (muteA && sender.ownerTag === "tab-A") return false;
      };
      await waitUntil(() => tabB.backend.currentRole === "host", 4000, "tabB promoted");
      muteA = false;
      hub.interceptor = undefined;

      // Release A's paused lease check -> A demotes, attaches to B, and MUST reject stale cookie with EBADF (8)!
      leasePause.resolve();
      const err = await page2Promise;
      expect(err).toMatchObject({ errno: 8 });
    } finally {
      hub.interceptor = undefined;
      leasePause.resolve();
      await tabB.close();
      await tabA.close();
    }
  });

  test("promotion drains cold append -> flush -> overwrite in strict barrier order", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-failover-flush-order-${crypto.randomUUID()}`;

    const promoteRelease = Promise.withResolvers<void>();
    const readRelease = Promise.withResolvers<void>();
    let pauseNextCutover = false;
    let cutoverPaused = false;
    let pauseNextRead = false;
    let readPaused = false;

    let tabA: TestTab | undefined;
    let tabB: TestTab | undefined;
    let tabC: TestTab | undefined;
    try {
      tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
      tabB = await openTab(broker, hub, store, {
        clientId: "tab-B",
        name,
        hooks: {
          async beforeCutoverBarrier() {
            if (pauseNextCutover) {
              pauseNextCutover = false;
              cutoverPaused = true;
              await promoteRelease.promise;
            }
          },
        },
      });
      store.beforeRead = async () => {
        if (pauseNextRead) {
          pauseNextRead = false;
          readPaused = true;
          await readRelease.promise;
        }
      };

      await tabA.client.asyncCall(
        "writeFile",
        ["/doc.txt", false, false],
        new TextEncoder().encode("old"),
      );
      await tabA.client.asyncCall("flush", []);

      pauseNextCutover = true;
      pauseNextRead = true;
      hub.killOwner("tab-A");
      broker.crashClient("tab-A");
      await waitUntil(() => cutoverPaused, 4000, "cutover barrier paused");

      // Queue cold append -> flush -> overwrite while Peer B is paused mid-promotion.
      let flushSettled = false;
      let overwriteSettled = false;
      const appendP = tabB.backend.execute(
        "writeFile",
        ["/doc.txt", true, false],
        new TextEncoder().encode("-A"),
      );
      const flushP = tabB.backend.flush().finally(() => {
        flushSettled = true;
      });
      void Promise.resolve(
        tabB.backend.execute(
          "writeFile",
          ["/doc.txt", false, false],
          new TextEncoder().encode("B"),
        ),
      ).then(
        () => {
          overwriteSettled = true;
        },
        () => {
          overwriteSettled = true;
        },
      );

      promoteRelease.resolve();
      await waitUntil(() => readPaused, 4000, "cold append hydration paused");
      await new Promise((r) => setTimeout(r, 20));
      expect(flushSettled).toBe(false);
      expect(overwriteSettled).toBe(false);

      readRelease.resolve();
      await flushP;
      await appendP;

      // Crash promoted Host B immediately after flush() resolved: storage MUST have "old-A"
      // (neither stale "old" nor later "B" that came after the flush barrier)!
      hub.killOwner("tab-B");
      broker.crashClient("tab-B");
      tabC = await openTab(broker, hub, store, { clientId: "tab-C", name });
      const bytes: Uint8Array = await tabC.client.asyncCall("readFile", ["/doc.txt"]);
      expect(new TextDecoder().decode(bytes)).toBe("old-A");
    } finally {
      store.beforeRead = undefined;
      promoteRelease.resolve();
      readRelease.resolve();
      await tabC?.close();
      await tabB?.close();
      await tabA?.close();
    }
  });

  function readCommittedFile(store: MockSharedStore, fileName: string): Uint8Array | undefined {
    const index = store.index;
    if (!index) return undefined;
    const byIno = new Map(index.nodes.map((n) => [n.ino, n]));
    const root = byIno.get(index.root);
    const entry = root?.children?.find(([n]) => n === fileName);
    if (!entry) return undefined;
    const node = byIno.get(entry[1]);
    if (!node || node.kind !== "file") return undefined;
    if (node.size === 0) return new Uint8Array();
    return node.data ? store.payloads.get(node.data)?.slice() : undefined;
  }

  test("Host client cold append holds local and Peer flush() and blocks another Peer write across barrier", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-host-flush-order-${crypto.randomUUID()}`;

    const readRelease = Promise.withResolvers<void>();
    let pauseNextRead = false;
    let readPaused = false;
    let writerReqArrivedAtHost = false;

    let tabSeed: TestTab | undefined;
    let tabHost: TestTab | undefined;
    let tabPeerFlush: TestTab | undefined;
    let tabPeerWriter: TestTab | undefined;
    try {
      tabSeed = await openTab(broker, hub, store, { clientId: "tab-seed", name });
      await tabSeed.client.asyncCall(
        "writeFile",
        ["/doc.txt", false, false],
        new TextEncoder().encode("old"),
      );
      await tabSeed.client.asyncCall("flush", []);
      await tabSeed.close();
      tabSeed = undefined;

      // Fresh Host opens with /doc.txt cold on disk; two separate Peers attach.
      tabHost = await openTab(broker, hub, store, { clientId: "tab-host", name });
      tabPeerFlush = await openTab(broker, hub, store, { clientId: "tab-peer-flush", name });
      tabPeerWriter = await openTab(broker, hub, store, { clientId: "tab-peer-writer", name });

      hub.interceptor = (_ch, sender, data) => {
        const msg = data as { kind?: string; op?: string } | undefined;
        if (
          sender.ownerTag === "tab-peer-writer" &&
          msg?.kind === "req" &&
          msg.op === "writeFile"
        ) {
          writerReqArrivedAtHost = true;
        }
      };
      store.beforeRead = async () => {
        if (pauseNextRead) {
          pauseNextRead = false;
          readPaused = true;
          await readRelease.promise;
        }
      };
      pauseNextRead = true;

      // Submit cold append through FilesystemService (prepare -> execute), not direct backend.execute().
      const appendP = tabHost.client.asyncCall(
        "writeFile",
        ["/doc.txt", true, false],
        new TextEncoder().encode("-A"),
      );
      await waitUntil(() => readPaused, 4000, "Host client cold append paused in hydration");

      let hostFlushDone = false;
      let clientFlushDone = false;
      let peerFlushDone = false;
      let peerLaterWriteDone = false;
      let committedAtHostFlush: Uint8Array | undefined;
      const hostFlushP = tabHost.backend.flush().finally(() => {
        hostFlushDone = true;
        committedAtHostFlush = readCommittedFile(store, "doc.txt");
      });
      const clientFlushP = tabHost.client.asyncCall("flush", []).finally(() => {
        clientFlushDone = true;
      });
      const peerFlushP = tabPeerFlush.client.asyncCall("flush", []).finally(() => {
        peerFlushDone = true;
      });
      // Separate Peer with no pending flush of its own sends a write directly to Host.
      const peerLaterWriteP = tabPeerWriter.client
        .asyncCall("writeFile", ["/doc.txt", false, false], new TextEncoder().encode("B"))
        .finally(() => {
          peerLaterWriteDone = true;
        });

      await waitUntil(
        () => writerReqArrivedAtHost,
        4000,
        "second Peer write reached Host while Host flush was pending",
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(hostFlushDone).toBe(false);
      expect(clientFlushDone).toBe(false);
      expect(peerFlushDone).toBe(false);
      expect(peerLaterWriteDone).toBe(false);

      readRelease.resolve();
      await Promise.all([appendP, hostFlushP, clientFlushP, peerFlushP, peerLaterWriteP]);

      // The committed snapshot at Host flush must be "old-A" (neither stale "old" nor second Peer's "B").
      expect(committedAtHostFlush).toBeDefined();
      expect(new TextDecoder().decode(committedAtHostFlush!)).toBe("old-A");
      // Second Peer's later write must have executed and succeeded after the barrier.
      const liveBytes: Uint8Array = await tabHost.client.asyncCall("readFile", ["/doc.txt"]);
      expect(new TextDecoder().decode(liveBytes)).toBe("B");
    } finally {
      hub.interceptor = undefined;
      store.beforeRead = undefined;
      readRelease.resolve();
      await tabPeerWriter?.close();
      await tabPeerFlush?.close();
      await tabHost?.close();
      await tabSeed?.close();
    }
  });

  test("cancelled Host client cold append returns ECANCELED, unblocks service queue while read stays paused, and leaves file unmodified", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-host-cancel-cold-append-${crypto.randomUUID()}`;

    const readRelease = Promise.withResolvers<void>();
    let pauseNextRead = false;
    let readPaused = false;

    let tabSeed: TestTab | undefined;
    let tabHost: TestTab | undefined;
    try {
      tabSeed = await openTab(broker, hub, store, { clientId: "tab-seed", name });
      await tabSeed.client.asyncCall(
        "writeFile",
        ["/cancel.txt", false, false],
        new TextEncoder().encode("old"),
      );
      await tabSeed.client.asyncCall("flush", []);
      await tabSeed.close();
      tabSeed = undefined;

      tabHost = await openTab(broker, hub, store, { clientId: "tab-host", name });
      store.beforeRead = async () => {
        if (pauseNextRead) {
          pauseNextRead = false;
          readPaused = true;
          await readRelease.promise;
        }
      };
      pauseNextRead = true;

      const completion = tabHost.client.submit(
        "writeFile",
        ["/cancel.txt", true, false],
        new TextEncoder().encode("-cancelled"),
      );
      try {
        await waitUntil(() => readPaused, 4000, "cold append paused in hydration before cancel");
        completion.cancel();
        let caught: unknown;
        try {
          await completion.value();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(FilesystemError);
        expect((caught as FilesystemError).errno).toBe(11);
      } finally {
        completion.release();
      }

      // With the cancelled append's storage read STILL paused, unrelated requests on the same
      // Host FilesystemService queue must progress immediately without stalling.
      await tabHost.client.asyncCall(
        "writeFile",
        ["/unrelated.txt", false, false],
        new TextEncoder().encode("ok"),
      );
      const unrelatedBytes: Uint8Array = await tabHost.client.asyncCall("readFile", [
        "/unrelated.txt",
      ]);
      expect(new TextDecoder().decode(unrelatedBytes)).toBe("ok");

      readRelease.resolve();
      await tabHost.client.asyncCall("flush", []);
      const liveBytes: Uint8Array = await tabHost.client.asyncCall("readFile", ["/cancel.txt"]);
      expect(new TextDecoder().decode(liveBytes)).toBe("old");
    } finally {
      store.beforeRead = undefined;
      readRelease.resolve();
      await tabHost?.close();
      await tabSeed?.close();
    }
  });

  test("cancelled Host-originated append queued across fence-loss failover does not commit on replacement Host", async () => {
    const f = await setupPausedFenceLossFixture("ws-fence-cancel-append");
    try {
      await f.clientA.asyncCall(
        "writeFile",
        ["/failover-cancel.txt", false, false],
        new TextEncoder().encode("old"),
      );
      await f.clientA.asyncCall("flush", []);

      await f.promoteBAndPauseFenceLoss();

      // Block tab-A from attaching to replacement Host B until we cancel the queued failover append.
      let blockAttach = true;
      f.hub.interceptor = (_ch, sender, msg) => {
        if (!blockAttach) return;
        const kind = msg && typeof msg === "object" ? Reflect.get(msg, "kind") : undefined;
        if (sender.ownerTag === "tab-A" && kind === "attach") return false;
        if (sender.ownerTag === "tab-B" && kind === "attached") return false;
      };

      const appendEntered = f.waitForBackendExecute("writeFile");
      const completion = f.clientA.submit(
        "writeFile",
        ["/failover-cancel.txt", true, false],
        new TextEncoder().encode("-cancelled"),
      );
      try {
        await appendEntered;
        // Release fence-loss so tab-A demotes into failover and enqueues the append on peerFailoverQueue.
        f.epochGate.resolve();
        await waitUntil(
          () => f.backendA.currentRole === "failover",
          4000,
          "tab-A demoted into failover while append is queued",
        );
        await new Promise((r) => setTimeout(r, 20));

        completion.cancel();
        let caught: unknown;
        try {
          await completion.value();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(FilesystemError);
        expect((caught as FilesystemError).errno).toBe(11);
      } finally {
        completion.release();
      }

      // Allow tab-A to reattach to replacement Host B and drain its failover queue.
      blockAttach = false;
      f.hub.interceptor = undefined;
      await waitUntil(
        () => f.backendA.currentRole === "peer",
        4000,
        "tab-A attached as Peer to replacement Host B",
      );
      await f.clientA.asyncCall(
        "writeFile",
        ["/probe.txt", false, false],
        new TextEncoder().encode("ok"),
      );
      const bytes: Uint8Array = await f.tabB.client.asyncCall("readFile", ["/failover-cancel.txt"]);
      expect(new TextDecoder().decode(bytes)).toBe("old");
    } finally {
      f.hub.interceptor = undefined;
      await f.cleanup();
    }
  });

  test("cancelled Peer chunked append mid-upload frees staged bytes and unblocks flush while chunk ack is withheld", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-peer-chunk-cancel-${crypto.randomUUID()}`;

    let tabA: TestTab | undefined;
    let tabB: TestTab | undefined;
    try {
      tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
      tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });

      await tabA.client.asyncCall(
        "writeFile",
        ["/chunk-cancel.txt", false, false],
        new TextEncoder().encode("old"),
      );
      await tabA.client.asyncCall("flush", []);

      const payload = new Uint8Array(1_572_864);
      payload.fill(0x41);
      const completion = tabB.client.submit(
        "writeFile",
        ["/chunk-cancel.txt", true, false],
        payload,
      );

      let firstChunkReqId: number | undefined;
      let initialSessionId: string | undefined;
      let flushSessionId: string | undefined;
      let cancelledMidUpload = false;
      let sawWriteFileReq = false;
      let stagedBytesAtCancel = 0;
      let holdAck = true;
      let withheldAck: { sender: MockChannel; data: unknown } | undefined;
      hub.interceptor = (_ch, sender, data) => {
        const msg = data as
          | { kind?: string; op?: string; reqId?: number; offset?: number; sessionId?: string }
          | undefined;
        if (!msg) return;
        // Gate heartbeat delivery while the chunk ack is held so lost-frame reset cannot race the test.
        if (holdAck && (msg.kind === "ping" || msg.kind === "pong")) return false;
        if (sender.ownerTag === "tab-B" && msg.kind === "chunk-put" && msg.offset === 0) {
          firstChunkReqId = msg.reqId;
          initialSessionId = msg.sessionId;
        }
        if (sender.ownerTag === "tab-B" && msg.kind === "req" && msg.op === "writeFile") {
          sawWriteFileReq = true;
        }
        if (sender.ownerTag === "tab-B" && msg.kind === "req" && msg.op === "flush") {
          flushSessionId = msg.sessionId;
        }
        // Withhold chunk-put #1 ack after Host stages the upload, and cancel while ack is still pending.
        if (
          !cancelledMidUpload &&
          sender.ownerTag === "tab-A" &&
          msg.kind === "res" &&
          firstChunkReqId !== undefined &&
          msg.reqId === firstChunkReqId
        ) {
          cancelledMidUpload = true;
          stagedBytesAtCancel = tabA!.backend.resources().multitabHostUsedUploadBytes ?? 0;
          withheldAck = { sender, data };
          completion.cancel();
          return false;
        }
      };

      try {
        let caught: unknown;
        try {
          await completion.value();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(FilesystemError);
        expect((caught as FilesystemError).errno).toBe(11);
      } finally {
        completion.release();
      }

      // While chunk-put #1 ack is STILL withheld, Host must already free staged bytes and a
      // following Peer flush must progress immediately on the original session.
      const peerCredits = tabB.backend as unknown as {
        peerAvailableFrames: number;
        peerAvailableBytes: number;
        peerGrantedFrames: number;
        peerGrantedBytes: number;
        peerSessionId?: string;
      };
      expect(cancelledMidUpload).toBe(true);
      expect(initialSessionId).toBeDefined();
      expect(stagedBytesAtCancel).toBe(payload.byteLength);
      await waitUntil(
        () => (tabA!.backend.resources().multitabHostUsedUploadBytes ?? 0) === 0,
        4000,
        "Host released staged upload while chunk ack was still withheld",
      );
      await tabB.client.asyncCall("flush", []);
      expect(flushSessionId).toBe(initialSessionId);
      expect(peerCredits.peerSessionId).toBe(initialSessionId);
      expect(sawWriteFileReq).toBe(false);
      // The withheld 1 MiB chunk-put's credits must still be charged until the late ack arrives.
      expect(peerCredits.peerAvailableFrames).toBe(peerCredits.peerGrantedFrames - 1);
      expect(peerCredits.peerAvailableBytes).toBe(peerCredits.peerGrantedBytes - 1024 * 1024);

      // Deliver the late chunk-put #1 ack on the same session and verify full credit return directly.
      holdAck = false;
      hub.interceptor = undefined;
      withheldAck?.sender.postMessage(withheldAck.data);
      await waitUntil(
        () =>
          peerCredits.peerAvailableFrames === peerCredits.peerGrantedFrames &&
          peerCredits.peerAvailableBytes === peerCredits.peerGrantedBytes,
        4000,
        "late chunk-put ack returned full Peer credits",
      );
      expect(peerCredits.peerSessionId).toBe(initialSessionId);

      const afterPayload = new Uint8Array(1_572_864);
      afterPayload.fill(0x52);
      await tabB.client.asyncCall("writeFile", ["/after-cancel.bin", false, false], afterPayload);
      await tabB.client.asyncCall("flush", []);
      const unchanged: Uint8Array = await tabA.client.asyncCall("readFile", ["/chunk-cancel.txt"]);
      expect(new TextDecoder().decode(unchanged)).toBe("old");
      const after: Uint8Array = await tabA.client.asyncCall("readFile", ["/after-cancel.bin"]);
      expect(after.byteLength).toBe(afterPayload.byteLength);
      expect(after[0]).toBe(0x52);
      expect(tabA.backend.resources().multitabHostUsedUploadBytes).toBe(0);
    } finally {
      hub.interceptor = undefined;
      await tabB?.close();
      await tabA?.close();
    }
  });

  test("dropped chunk-abort frame is recovered by heartbeat settlement without disconnecting Peer", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-peer-chunk-abort-drop-${crypto.randomUUID()}`;

    let tabA: TestTab | undefined;
    let tabB: TestTab | undefined;
    try {
      tabA = await openTab(broker, hub, store, { clientId: "tab-A", name });
      tabB = await openTab(broker, hub, store, { clientId: "tab-B", name });

      await tabA.client.asyncCall(
        "writeFile",
        ["/abort-drop.txt", false, false],
        new TextEncoder().encode("old"),
      );
      await tabA.client.asyncCall("flush", []);

      const payload = new Uint8Array(1_572_864);
      payload.fill(0x42);
      const completion = tabB.client.submit("writeFile", ["/abort-drop.txt", true, false], payload);

      let firstChunkReqId: number | undefined;
      let initialSessionId: string | undefined;
      let settledAbortInPong = false;
      let cancelledMidUpload = false;
      let droppedAborts = 0;
      let stagedBytesAtCancel = 0;
      hub.interceptor = (_ch, sender, data) => {
        const msg = data as
          | {
              kind?: string;
              reqId?: number;
              offset?: number;
              sessionId?: string;
              settledUploadAborts?: readonly string[];
            }
          | undefined;
        if (!msg) return;
        if (sender.ownerTag === "tab-B" && msg.kind === "chunk-abort") {
          droppedAborts++;
          return false;
        }
        if (sender.ownerTag === "tab-B" && msg.kind === "chunk-put" && msg.offset === 0) {
          firstChunkReqId = msg.reqId;
          initialSessionId = msg.sessionId;
        }
        if (
          sender.ownerTag === "tab-A" &&
          msg.kind === "pong" &&
          msg.sessionId === initialSessionId &&
          (msg.settledUploadAborts?.length ?? 0) > 0
        ) {
          settledAbortInPong = true;
        }
        if (
          !cancelledMidUpload &&
          sender.ownerTag === "tab-A" &&
          msg.kind === "res" &&
          firstChunkReqId !== undefined &&
          msg.reqId === firstChunkReqId
        ) {
          cancelledMidUpload = true;
          stagedBytesAtCancel = tabA!.backend.resources().multitabHostUsedUploadBytes ?? 0;
          completion.cancel();
        }
      };

      try {
        let caught: unknown;
        try {
          await completion.value();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(FilesystemError);
        expect((caught as FilesystemError).errno).toBe(11);
      } finally {
        completion.release();
      }

      expect(cancelledMidUpload).toBe(true);
      expect(initialSessionId).toBeDefined();
      expect(stagedBytesAtCancel).toBe(payload.byteLength);
      await waitUntil(
        () => droppedAborts >= 1,
        4000,
        "direct chunk-abort frame emitted and dropped",
      );
      // Even with direct chunk-abort frames dropped, heartbeat ping/pong settlement frees the staged
      // upload and clears the Peer's pending settlement without resetting or disconnecting the session.
      await waitUntil(
        () =>
          (tabA!.backend.resources().multitabHostUsedUploadBytes ?? 0) === 0 &&
          (tabB!.backend.resources().multitabPeerPendingSettlements ?? -1) === 0,
        4000,
        "heartbeat settlement freed staged upload and cleared Peer pending settlements",
      );
      expect(settledAbortInPong).toBe(true);
      expect(tabB.backend.currentRole).toBe("peer");
      expect((tabB.backend as unknown as { peerSessionId?: string }).peerSessionId).toBe(
        initialSessionId,
      );
      const unchanged: Uint8Array = await tabA.client.asyncCall("readFile", ["/abort-drop.txt"]);
      expect(new TextDecoder().decode(unchanged)).toBe("old");
    } finally {
      hub.interceptor = undefined;
      await tabB?.close();
      await tabA?.close();
    }
  });

  test("Peer chunked write interrupted by step-down retry orders write reply -> flush reply -> later write", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-peer-flush-retry-order-${crypto.randomUUID()}`;
    const flushGate = Promise.withResolvers<void>();
    let stepDownTriggered = false;
    let sawRetry = false;
    let committedAtFlushReply: Uint8Array | undefined;

    let tabA: TestTab | undefined;
    let tabB: TestTab | undefined;
    try {
      tabA = await openTab(broker, hub, store, {
        clientId: "tab-A",
        name,
        implementation: "opfs-memory",
        hooks: {
          async beforeCooperativeFlush() {
            await flushGate.promise;
          },
        },
      });
      tabB = await openTab(broker, hub, store, {
        clientId: "tab-B",
        name,
        implementation: "opfs-memory",
      });

      await tabA.client.asyncCall(
        "writeFile",
        ["/big.bin", false, false],
        new TextEncoder().encode("old"),
      );
      await tabA.client.asyncCall("flush", []);

      // Transient cooperative flush failure forces Host A to restore ready so Peer B retries upload.
      store.flushFault = { failOnce: new Error("transient cooperative flush failure") };

      const wireEvents: string[] = [];
      const write1ReqIds = new Set<number>();
      const flushReqIds = new Set<number>();
      const write2ReqIds = new Set<number>();
      hub.interceptor = (_ch, sender, data) => {
        const msg = data as
          | {
              kind?: string;
              op?: string;
              reqId?: number;
              offset?: number;
              uploadId?: string;
              ok?: boolean;
              retry?: boolean;
            }
          | undefined;
        if (!msg) return;
        if (
          !stepDownTriggered &&
          sender.ownerTag === "tab-B" &&
          msg.kind === "chunk-put" &&
          msg.offset === 1024 * 1024
        ) {
          stepDownTriggered = true;
          const ctrl = hub.create(
            `waffle:multitab:v2:ctrl:${multitabScope("opfs-memory", name)}`,
            "trigger",
          );
          ctrl.postMessage({
            kind: "cooperative-step-down",
            targetAttemptId: tabA!.backend.attemptId!,
            targetTerm: tabA!.backend.currentHostTerm.toString(16),
          } satisfies ControlMessage);
          ctrl.close();
          setTimeout(() => flushGate.resolve(), 25);
        }
        if (sender.ownerTag === "tab-A" && msg.retry === true) {
          sawRetry = true;
        }
        if (typeof msg.reqId !== "number") return;
        if (sender.ownerTag === "tab-B" && msg.kind === "req" && msg.op) {
          if (msg.op === "writeFile" && msg.uploadId !== undefined) {
            write1ReqIds.add(msg.reqId);
            wireEvents.push("req:writeFile#1");
          } else if (msg.op === "flush") {
            flushReqIds.add(msg.reqId);
            wireEvents.push("req:flush");
          } else if (msg.op === "writeFile") {
            write2ReqIds.add(msg.reqId);
            wireEvents.push("req:writeFile#2");
          }
        }
        if (sender.ownerTag === "tab-A" && msg.kind === "res" && msg.ok === true) {
          if (write1ReqIds.has(msg.reqId)) wireEvents.push("res:writeFile#1");
          if (flushReqIds.has(msg.reqId)) {
            wireEvents.push("res:flush");
            committedAtFlushReply = readCommittedFile(store, "big.bin");
          }
          if (write2ReqIds.has(msg.reqId)) wireEvents.push("res:writeFile#2");
        }
      };

      const bigBytes = new Uint8Array(1_572_864);
      bigBytes.fill(0x5a);
      bigBytes[0] = 0x11;
      bigBytes[bigBytes.length - 1] = 0x99;

      const bigWriteP = tabB.backend.execute("writeFile", ["/big.bin", false, false], bigBytes);
      const flushP = tabB.backend.flush();
      const afterWriteP = tabB.backend.execute(
        "writeFile",
        ["/big.bin", false, false],
        new TextEncoder().encode("after-flush"),
      );

      await Promise.all([bigWriteP, flushP, afterWriteP]);

      expect(stepDownTriggered).toBe(true);
      expect(sawRetry).toBe(true);
      const idxWrite1Res = wireEvents.indexOf("res:writeFile#1");
      const idxFlushReq = wireEvents.indexOf("req:flush");
      const idxFlushRes = wireEvents.indexOf("res:flush");
      const idxWrite2Req = wireEvents.indexOf("req:writeFile#2");
      const idxWrite2Res = wireEvents.indexOf("res:writeFile#2");
      expect(idxWrite1Res).toBeGreaterThanOrEqual(0);
      expect(idxFlushReq).toBeGreaterThan(idxWrite1Res);
      expect(idxFlushRes).toBeGreaterThan(idxFlushReq);
      expect(idxWrite2Req).toBeGreaterThan(idxFlushRes);
      expect(idxWrite2Res).toBeGreaterThan(idxWrite2Req);

      // The committed store snapshot at flush reply must hold the 1.5 MiB upload (not "old" or "after-flush").
      expect(committedAtFlushReply).toBeDefined();
      expect(committedAtFlushReply!.byteLength).toBe(bigBytes.byteLength);
      expect(committedAtFlushReply![0]).toBe(0x11);
      expect(committedAtFlushReply![committedAtFlushReply!.byteLength - 1]).toBe(0x99);

      const liveBytes: Uint8Array = await tabA.client.asyncCall("readFile", ["/big.bin"]);
      expect(new TextDecoder().decode(liveBytes)).toBe("after-flush");
      expect(tabA.backend.resources().multitabHostUsedUploadBytes).toBe(0);
    } finally {
      hub.interceptor = undefined;
      flushGate.resolve();
      await tabB?.close();
      await tabA?.close();
    }
  });

  test("queued descriptor sync retains target handle across immediate last release on Host and Peer", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-sync-retain-release-${crypto.randomUUID()}`;

    let readRelease = Promise.withResolvers<void>();
    let pauseNextRead = false;
    let readPaused = false;

    let tabSeed: TestTab | undefined;
    let tabHost: TestTab | undefined;
    let tabPeer: TestTab | undefined;
    let tabCheck: TestTab | undefined;
    try {
      tabSeed = await openTab(broker, hub, store, { clientId: "tab-seed", name });
      await tabSeed.client.asyncCall(
        "writeFile",
        ["/cold-host.txt", false, false],
        new TextEncoder().encode("h0"),
      );
      await tabSeed.client.asyncCall(
        "writeFile",
        ["/cold-peer.txt", false, false],
        new TextEncoder().encode("p0"),
      );
      await tabSeed.client.asyncCall(
        "writeFile",
        ["/sync.txt", false, false],
        new TextEncoder().encode("v1"),
      );
      await tabSeed.client.asyncCall("flush", []);
      await tabSeed.close();
      tabSeed = undefined;

      tabHost = await openTab(broker, hub, store, { clientId: "tab-host", name });
      tabPeer = await openTab(broker, hub, store, { clientId: "tab-peer", name });

      store.beforeRead = async (key) => {
        if (pauseNextRead && key !== "") {
          pauseNextRead = false;
          readPaused = true;
          await readRelease.promise;
        }
      };

      // Host case: pause a Peer cold append on Host, then queue Host sync(h) followed immediately by last release(h).
      const rootHost: number = await tabHost.client.asyncCall("preopen", ["/"]);
      const hostRes = (await tabHost.client.asyncCall("resolve", [rootHost, "sync.txt", true])) as {
        node?: number;
      };
      const hostHandle = hostRes.node!;
      await tabHost.client.asyncCall("retain", [hostHandle]);
      await tabHost.client.asyncCall("write", [hostHandle, 0], new TextEncoder().encode("v2"));

      pauseNextRead = true;
      const hostPauseAppend = tabPeer.client.asyncCall(
        "writeFile",
        ["/cold-host.txt", true, false],
        new TextEncoder().encode("-1"),
      );
      await waitUntil(() => readPaused, 4000, "Host cold append paused before sync+release");

      let hostSyncDone = false;
      const hostSyncP = tabHost.client.asyncCall("sync", [hostHandle]).finally(() => {
        hostSyncDone = true;
      });
      await tabHost.client.asyncCall("release", [hostHandle]);
      expect(hostSyncDone).toBe(false);

      readRelease.resolve();
      expect(await hostSyncP).toBe(0);
      await hostPauseAppend;

      // Peer case: pause a Host cold append, then queue Peer sync(ph) followed immediately by last release(ph).
      const rootPeer: number = await tabPeer.client.asyncCall("preopen", ["/"]);
      const peerRes = (await tabPeer.client.asyncCall("resolve", [rootPeer, "sync.txt", true])) as {
        node?: number;
      };
      const peerHandle = peerRes.node!;
      await tabPeer.client.asyncCall("retain", [peerHandle]);
      await tabPeer.client.asyncCall("write", [peerHandle, 0], new TextEncoder().encode("v3"));

      readRelease = Promise.withResolvers<void>();
      readPaused = false;
      pauseNextRead = true;
      const peerPauseAppend = tabHost.client.asyncCall(
        "writeFile",
        ["/cold-peer.txt", true, false],
        new TextEncoder().encode("-2"),
      );
      await waitUntil(() => readPaused, 4000, "Host cold append paused before Peer sync+release");

      let peerSyncDone = false;
      const peerSyncP = tabPeer.client.asyncCall("sync", [peerHandle]).finally(() => {
        peerSyncDone = true;
      });
      await tabPeer.client.asyncCall("release", [peerHandle]);
      expect(peerSyncDone).toBe(false);

      readRelease.resolve();
      expect(await peerSyncP).toBe(0);
      await peerPauseAppend;

      // Crash both tabs immediately after Peer sync resolved: /sync.txt MUST be "v3" on disk.
      hub.killOwner("tab-host");
      broker.crashClient("tab-host");
      hub.killOwner("tab-peer");
      broker.crashClient("tab-peer");
      tabCheck = await openTab(broker, hub, store, { clientId: "tab-check", name });
      const synced: Uint8Array = await tabCheck.client.asyncCall("readFile", ["/sync.txt"]);
      expect(new TextDecoder().decode(synced)).toBe("v3");
    } finally {
      store.beforeRead = undefined;
      readRelease.resolve();
      await tabCheck?.close();
      await tabPeer?.close();
      await tabHost?.close();
      await tabSeed?.close();
    }
  });

  test("multitab peer readdir, listFiles, and directory lookup preserve raw-byte names and symlink targets", async () => {
    const broker = new MockLockBroker();
    const hub = new MockBroadcastHub();
    const store = new MockSharedStore();
    const name = `ws-k10-wire-${crypto.randomUUID()}`;
    const rawDir = decodePathBytes(Uint8Array.of(0x64, 0x80));
    const rawFile = decodePathBytes(Uint8Array.of(0x66, 0x81));
    const rawLink = decodePathBytes(Uint8Array.of(0x6c, 0xfe));
    const rawTarget = `/${rawDir}/${rawFile}`;

    const tabHost = await openTab(broker, hub, store, { clientId: "tab-host", name });
    const tabPeer = await openTab(broker, hub, store, { clientId: "tab-peer", name });
    try {
      await tabHost.client.asyncCall("mkdirp", [`/${rawDir}`]);
      await tabHost.client.asyncCall(
        "writeFile",
        [`/${rawDir}/${rawFile}`, true, false],
        new TextEncoder().encode("raw-wire-payload"),
      );
      const dirHandle = await tabHost.client.asyncCall("preopen", [`/${rawDir}`]);
      const symlinkErrno = await tabHost.client.asyncCall("symlink", [
        { parent: dirHandle, name: rawLink },
        rawTarget,
      ]);
      expect(symlinkErrno).toBe(0);

      const peerDirHandle = await tabPeer.client.asyncCall("preopen", [`/${rawDir}`]);
      const entries = (await tabPeer.client.asyncCall("readdir", [peerDirHandle])) as {
        name: string;
        kind: string;
      }[];
      expect(entries.map((entry) => entry.name).toSorted()).toEqual(
        [".", "..", rawFile, rawLink].toSorted(),
      );

      const files = (await tabPeer.client.asyncCall("listFiles", [`/${rawDir}`])) as string[];
      expect(files).toEqual([`/${rawDir}/${rawFile}`]);

      const dirLookup = (await tabPeer.client.asyncCall("lookup", [`/${rawDir}`])) as {
        kind: string;
        children: Map<string, { kind: string; target?: string }>;
      };
      expect(dirLookup.kind).toBe("dir");
      expect(dirLookup.children.get(rawFile)?.kind).toBe("file");
      expect(dirLookup.children.get(rawLink)?.kind).toBe("symlink");
      expect(dirLookup.children.get(rawLink)?.target).toBe(rawTarget);
    } finally {
      await tabPeer.close();
      await tabHost.close();
    }
  });
});
