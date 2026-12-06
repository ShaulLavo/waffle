import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { OwnerDoorbell, type DoorbellStep } from "../proc/owner/doorbell.ts";
import { WakeTick } from "../proc/owner/wake.ts";
import {
  allocateOwnerRequestArea,
  OWNER_BODY_INITIAL_BYTES,
  OWNER_BODY_MAX_BYTES,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
  type OwnerRequestCopy,
} from "../proc/owner/lane.ts";
import {
  decodeOwnerRequest,
  encodeOwnerRequest,
  KNOWN_RIGHTS,
  type OwnerRequestBody,
} from "../proc/owner/request-codec.ts";
import { ProcessErrno } from "../proc/types.ts";

/** Outcome caps, not timings: a hang fails the test instead of the suite. */
const HANG_MS = 10_000;

function body(overrides: Partial<OwnerRequestBody> = {}): OwnerRequestBody {
  return {
    executable: "/bin/sh",
    argv: ["sh", "-c", "echo é"],
    env: { HOME: "/home", PATH: "/bin" },
    cwd: "/",
    job: 0,
    fds: [{ child: 1, parent: 4 }],
    bindings: [{ fd: 1, reference: 0, rightsBase: KNOWN_RIGHTS, rightsInheriting: 0n }],
    resources: [{ kind: "vfs", resource: "file", kernelFd: 9 }],
    launchData: false,
    ...overrides,
  };
}

function errno(run: () => unknown): number | undefined {
  try {
    run();
  } catch (error) {
    return (error as { errno?: number }).errno;
  }
  return undefined;
}

function area() {
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const shared = allocateOwnerRequestArea();
  return {
    doorbell,
    shared,
    guest: new OwnerRequestLane(shared, doorbell),
    owner: new OwnerLaneView(shared),
  };
}

function deferred() {
  return Promise.withResolvers<void>();
}

describe("owner request codec", () => {
  test("round-trips every field, including optional ones and a pty binding", () => {
    const request = body({
      processKind: "thread",
      jobLifetime: "caller-fatal",
      cgroup: "/jobs/a",
      worker: { resourceLimits: { maxOld: 64 }, name: "w", flags: [true, null, -0, 1.5] },
      bindings: [
        { fd: 0, reference: 1, rightsBase: 2n, rightsInheriting: 4n, preopen: "/tmp" },
        { fd: 1, reference: 0, rightsBase: KNOWN_RIGHTS, rightsInheriting: KNOWN_RIGHTS },
      ],
      resources: [
        { kind: "pipe", pipeId: "id-1", mode: "write", slot: 3, incarnation: 7 },
        {
          kind: "pty",
          role: "slave",
          read: { pipeId: "a", mode: "read", slot: 0, incarnation: 1 },
          write: { pipeId: "b", mode: "write", slot: 1, incarnation: 2 },
        },
        { kind: "vfs", resource: "directory", kernelFd: 0x7fff_ffff },
        { kind: "machine-id-file", machineId: "abc", fdflags: 4 },
        { kind: "plain", token: { kind: "terminal", fd: 1, name: null } },
      ],
      launchData: true,
    });
    expect(decodeOwnerRequest(encodeOwnerRequest(request))).toEqual(request);
  });

  test("an environment variable named __proto__ survives as an own property", () => {
    const env: Record<string, string> = { A: "1" };
    Object.defineProperty(env, "__proto__", { value: "x", enumerable: true });
    const decoded = decodeOwnerRequest(encodeOwnerRequest(body({ env })));
    expect(Object.hasOwn(decoded.env, "__proto__")).toBe(true);
    expect(decoded.env["__proto__"]).toBe("x");
    expect(Object.getPrototypeOf(decoded.env)).toBe(Object.prototype);
  });

  test("worker values beyond plain data fail EINVAL", () => {
    const shapes: unknown[] = [
      new SharedArrayBuffer(4),
      new Map(),
      new Set(),
      new Date(0),
      new Uint8Array(1),
      { big: 1n },
      { fn: () => 0 },
      { nested: new Map() },
    ];
    for (const worker of shapes)
      expect(errno(() => encodeOwnerRequest(body({ worker: worker as never })))).toBe(
        ProcessErrno.INVAL,
      );
  });

  test("a lone surrogate is refused at encode, ill-formed UTF-8 at decode", () => {
    expect(errno(() => encodeOwnerRequest(body({ argv: ["\ud800"] })))).toBe(ProcessErrno.INVAL);
    const bytes = encodeOwnerRequest(body({ executable: "ab" }));
    // The executable's bytes follow the flags word and its length.
    bytes[8] = 0xff;
    expect(errno(() => decodeOwnerRequest(bytes))).toBe(ProcessErrno.INVAL);
  });

  test("unknown rights bits are refused in both directions", () => {
    const unknown = KNOWN_RIGHTS + 1n;
    const bad = body({
      bindings: [{ fd: 1, reference: 0, rightsBase: unknown, rightsInheriting: 0n }],
    });
    expect(errno(() => encodeOwnerRequest(bad))).toBe(ProcessErrno.INVAL);
    const bytes = encodeOwnerRequest(body());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The resource list (count, vfs tag, kind, fd) follows the last binding's rights.
    const offset = bytes.byteLength - 4 - 1 - 1 - 8 - 16;
    view.setBigUint64(offset, 1n << 40n, true);
    expect(errno(() => decodeOwnerRequest(bytes))).toBe(ProcessErrno.INVAL);
  });

  test("malformed counts, truncation and trailing bytes are EINVAL", () => {
    const bytes = encodeOwnerRequest(body());
    for (let length = 0; length < bytes.byteLength; length++)
      expect(errno(() => decodeOwnerRequest(bytes.slice(0, length)))).toBe(ProcessErrno.INVAL);
    const trailing = new Uint8Array(bytes.byteLength + 1);
    trailing.set(bytes);
    expect(errno(() => decodeOwnerRequest(trailing))).toBe(ProcessErrno.INVAL);
    const huge = bytes.slice();
    // argv's count follows the flags word and the executable string.
    new DataView(huge.buffer).setUint32(4 + 4 + 7, 0xffff_ffff, true);
    expect(errno(() => decodeOwnerRequest(huge))).toBe(ProcessErrno.INVAL);
  });

  test("a number that does not fit its field is refused, never wrapped", () => {
    for (const fds of [[7], [{ child: 1.5, parent: 0 }], [{ child: 2 ** 31, parent: 0 }]])
      expect(errno(() => encodeOwnerRequest(body({ fds: fds as never })))).toBe(ProcessErrno.INVAL);
    expect(
      errno(() =>
        encodeOwnerRequest(body({ resources: [{ kind: "vfs", resource: "file", kernelFd: -1 }] })),
      ),
    ).toBe(ProcessErrno.INVAL);
    expect(encodeOwnerRequest(body({ fds: [{ child: -1, parent: 0x7fff_ffff }] }))).toBeDefined();
  });

  test("a body over 128 KiB fails E2BIG; one at the limit encodes", () => {
    const base = encodeOwnerRequest(body({ argv: [""] })).byteLength;
    const exact = encodeOwnerRequest(body({ argv: ["x".repeat(OWNER_BODY_MAX_BYTES - base)] }));
    expect(exact.byteLength).toBe(OWNER_BODY_MAX_BYTES);
    expect(
      errno(() =>
        encodeOwnerRequest(body({ argv: ["x".repeat(OWNER_BODY_MAX_BYTES - base + 1)] })),
      ),
    ).toBe(ProcessErrno.TOOBIG);
  });
});

describe("owner request area", () => {
  test("publish writes the body, rings once, and the owner copies it once", () => {
    const { doorbell, guest, owner } = area();
    const bytes = encodeOwnerRequest(body());
    const id = guest.publish(bytes);
    expect(Atomics.load(new Int32Array(doorbell), 0)).toBe(1);
    const copy = owner.claim() as Extract<OwnerRequestCopy, { body: Uint8Array }>;
    expect(copy.id).toBe(id);
    expect(decodeOwnerRequest(copy.body)).toEqual(body());
    // The copy is the owner's: a later rewrite of the region does not reach it.
    expect(copy.body.buffer).not.toBeInstanceOf(SharedArrayBuffer);
    expect(owner.claim()).toBeUndefined();
    owner.complete(id, 42);
    expect(guest.result(id)).toBe(42);
  });

  test("an exact-limit body grows the region; an oversize one writes nothing", () => {
    const { shared, guest, owner } = area();
    expect(shared.body.byteLength).toBe(OWNER_BODY_INITIAL_BYTES);
    const exact = new Uint8Array(OWNER_BODY_MAX_BYTES).fill(7);
    const id = guest.publish(exact);
    expect(shared.body.byteLength).toBe(OWNER_BODY_MAX_BYTES);
    const copy = owner.claim() as Extract<OwnerRequestCopy, { body: Uint8Array }>;
    expect(copy.body.byteLength).toBe(OWNER_BODY_MAX_BYTES);
    owner.complete(id, 0);
    const before = new Uint8Array(shared.lane).slice();
    expect(errno(() => guest.publish(new Uint8Array(OWNER_BODY_MAX_BYTES + 1)))).toBe(
      ProcessErrno.TOOBIG,
    );
    expect(Array.from(new Uint8Array(shared.lane))).toEqual(Array.from(before));
  });

  test("a declared length larger than the region is refused before any decode", () => {
    const { shared, guest, owner } = area();
    const id = guest.publish(new Uint8Array(16));
    // A racing or buggy writer rewrites the length past the region's full valid prefix.
    new Int32Array(shared.lane)[5] = shared.body.byteLength + 1;
    expect(owner.claim()).toEqual({ id, errno: ProcessErrno.INVAL });
    owner.complete(id, -ProcessErrno.INVAL);
    // The next request on the same lane succeeds.
    const next = guest.publish(encodeOwnerRequest(body()));
    const copy = owner.claim() as Extract<OwnerRequestCopy, { body: Uint8Array }>;
    expect(copy.id).toBe(next);
    expect(decodeOwnerRequest(copy.body)).toEqual(body());
  });

  test("a cancel that wins leaves nothing to claim; a late cancel loses to the claim", () => {
    const { guest, owner } = area();
    const first = guest.publish(new Uint8Array(1));
    expect(guest.cancel(first)).toBe(true);
    expect(owner.claim()).toBeUndefined();
    const second = guest.publish(new Uint8Array(1));
    expect(second).toBe(first + 1);
    expect(owner.claim()?.id).toBe(second);
    // A cancel of the next id races the claim of this one and loses.
    expect(guest.cancel(second)).toBe(false);
    owner.complete(second, 5);
    expect(guest.result(second)).toBe(5);
  });

  test("the attachment is posted before the marker and the marker before publication", () => {
    const { guest, owner } = area();
    const order: string[] = [];
    const id = guest.publish(new Uint8Array(1), (posted) => {
      order.push(`attach ${posted}`);
      expect(owner.attached()).toBe(0);
      expect(owner.pending()).toBeUndefined();
    });
    expect(order).toEqual([`attach ${id}`]);
    expect(owner.attached()).toBe(id);
    guest.announce();
    guest.announce();
    expect(owner.announced()).toBe(2);
  });
});

describe("owner doorbell", () => {
  function harness(recheckMs: number, barrier?: (step: DoorbellStep) => Promise<void> | void) {
    const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
    const served: { key: number; id: number }[] = [];
    const waiters: (() => void)[] = [];
    const scanner = new OwnerDoorbell(
      doorbell,
      (key, request) => {
        served.push({ key, id: request.id });
        for (const wake of waiters.splice(0)) wake();
      },
      new WakeTick(recheckMs),
      barrier,
    );
    const image = () => {
      const shared = allocateOwnerRequestArea();
      return {
        shared,
        guest: new OwnerRequestLane(shared, doorbell),
        owner: new OwnerLaneView(shared),
      };
    };
    const servedCount = async (count: number) => {
      const deadline = Date.now() + HANG_MS;
      while (served.length < count) {
        if (Date.now() > deadline) throw new Error(`served ${served.length} of ${count}`);
        const { promise, resolve } = Promise.withResolvers<void>();
        waiters.push(resolve);
        await Promise.race([promise, Bun.sleep(50)]);
      }
    };
    return { scanner, served, image, servedCount, doorbell };
  }

  test("a publication between the final scan and the arm is served without the backstop", async () => {
    const hold = deferred();
    let held = false;
    const scanned = deferred();
    const h = harness(HANG_MS * 10, async (step) => {
      if (step !== "scanned" || held) return;
      held = true;
      scanned.resolve();
      await hold.promise;
    });
    const a = h.image();
    h.scanner.add(1, a.owner);
    await scanned.promise;
    // The scan found nothing; publish before the scanner arms its wait.
    const id = a.guest.publish(new Uint8Array(1));
    hold.resolve();
    await h.servedCount(1);
    expect(h.served).toEqual([{ key: 1, id }]);
    expect(h.scanner.stats.backstopFinds).toBe(0);
    h.scanner.stop();
  });

  test("a notify lost to the armed waiter is recovered by the backstop", async () => {
    const h = harness(20);
    const a = h.image();
    h.scanner.add(1, a.owner);
    await Bun.sleep(5);
    // Publish without ringing: as if the wake never reached the waiter.
    const words = new Int32Array(a.shared.lane);
    const state = new BigInt64Array(a.shared.lane, 0, 1);
    words[5] = 0;
    Atomics.store(state, 0, (1n << 8n) | 1n);
    await h.servedCount(1);
    expect(h.served).toEqual([{ key: 1, id: 1 }]);
    // The tick, not a notify, found it.
    expect(h.scanner.stats.backstopFinds).toBe(1);
    h.scanner.stop();
  });

  test("an armed doorbell takes one interval's ticks while idle and no timer per wake", () => {
    const fixture = fileURLToPath(new URL("./fixtures/doorbell-timers.ts", import.meta.url));
    const run = Bun.spawnSync(["bun", fixture], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: HANG_MS,
    });
    expect(run.stderr.toString()).toBe("");
    const report = JSON.parse(run.stdout.toString()) as {
      served: number;
      idleTicks: number;
      idleMaxTicks: number;
      intervals: number;
      timeouts: number;
    };
    expect(report.served).toBe(50);
    expect(report.idleTicks).toBeLessThanOrEqual(report.idleMaxTicks);
    expect(report.intervals).toBe(1);
    expect(report.timeouts).toBe(0);
  });

  test("idle backstop ticks keep one native waiter on the doorbell", async () => {
    const h = harness(5);
    const a = h.image();
    h.scanner.add(1, a.owner);
    // Many ticks pass with the sequence unchanged.
    const deadline = Date.now() + HANG_MS;
    while (h.scanner.stats.scans < 10 && Date.now() < deadline) await Bun.sleep(5);
    expect(h.scanner.stats.scans).toBeGreaterThanOrEqual(10);
    // A notify wakes every waiter armed on the doorbell: only the scanner's one.
    expect(Atomics.notify(new Int32Array(h.doorbell), 0)).toBe(1);
    h.scanner.stop();
  });

  test("the backstop tick cancels its interval once nothing waits on it", async () => {
    const tick = new WakeTick(5);
    await tick.next();
    await tick.next();
    expect(Reflect.get(tick, "interval")).toBeDefined();
    // No one asks for the next tick: one idle tick later the interval is gone.
    const deadline = Date.now() + HANG_MS;
    while (Reflect.get(tick, "interval") !== undefined && Date.now() < deadline) await Bun.sleep(5);
    expect(Reflect.get(tick, "interval")).toBeUndefined();
    // A later wait starts it again.
    await tick.next();
    tick.stop();
    expect(Reflect.get(tick, "interval")).toBeUndefined();
  });

  test("a stopped doorbell scans no more", async () => {
    const h = harness(5);
    const a = h.image();
    h.scanner.add(1, a.owner);
    await Bun.sleep(20);
    h.scanner.stop();
    await Bun.sleep(1);
    const scans = h.scanner.stats.scans;
    await Bun.sleep(40);
    expect(h.scanner.stats.scans).toBe(scans);
  });

  test("a publication before registration is served when the image registers", async () => {
    const h = harness(HANG_MS * 10);
    const a = h.image();
    const id = a.guest.publish(new Uint8Array(1));
    h.scanner.add(7, a.owner);
    await h.servedCount(1);
    expect(h.served).toEqual([{ key: 7, id }]);
    h.scanner.stop();
  });

  test("a spurious ring rescans and serves nothing", async () => {
    const h = harness(HANG_MS * 10);
    const a = h.image();
    h.scanner.add(1, a.owner);
    const before = h.scanner.stats.scans;
    Atomics.add(new Int32Array(h.doorbell), 0, 1);
    Atomics.notify(new Int32Array(h.doorbell), 0);
    const deadline = Date.now() + HANG_MS;
    while (h.scanner.stats.scans === before && Date.now() < deadline) await Bun.sleep(1);
    expect(h.scanner.stats.scans).toBeGreaterThan(before);
    expect(h.served).toEqual([]);
    h.scanner.stop();
  });

  test("a second image is served while the first image's request is still unanswered", async () => {
    const h = harness(HANG_MS * 10);
    const a = h.image();
    const b = h.image();
    h.scanner.add(1, a.owner);
    h.scanner.add(2, b.owner);
    a.guest.publish(new Uint8Array(1));
    await h.servedCount(1);
    // Image 1's request stays claimed (its fence or kernel wait is pending).
    const id = b.guest.publish(new Uint8Array(1));
    await h.servedCount(2);
    expect(h.served[1]).toEqual({ key: 2, id });
    h.scanner.stop();
  });
});
