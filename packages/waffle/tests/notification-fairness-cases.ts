import { NOTIFICATION_STATE_BYTES, notificationParker } from "./fixtures/notification-park.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { WORD_WATCH_CELLS_BASE } from "../vfs/transport/lane-layout.js";
import { PipeController } from "../proc/pipes.js";
import { createRing, RingReader, RingWriter } from "../browser/net/ring.js";
import { Kind } from "../browser/net/protocol.js";
import { createNotificationBridge } from "../browser/notification-relay.js";
import type { TrafficRequest } from "./fixtures/notification-traffic-worker.js";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

class Notices {
  private events = new Map<string, Record<string, unknown>[]>();
  private pending = new Map<string, (data: Record<string, unknown>) => void>();
  private reject = new Map<string, (error: Error) => void>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private failure: Error | undefined;
  private history: string[] = [];
  constructor(worker: Worker) {
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data === "string") this.accept({ type: data });
      else if (data && typeof data === "object") this.accept(data);
    };
    worker.onerror = (event) => this.accept({ type: "error", message: event.message });
  }
  accept(data: object): void {
    if (!("type" in data) || typeof data.type !== "string") return;
    this.history.push(data.type);
    if (data.type === "error") {
      this.failure = new Error("message" in data ? String(data.message) : "Worker failed");
      for (const reject of this.reject.values()) reject(this.failure);
      this.close();
      return;
    }
    const notice = { ...data };
    const pending = this.pending.get(data.type);
    if (pending) pending(notice);
    else this.events.set(data.type, (this.events.get(data.type) ?? []).concat([notice]));
  }
  wait(type: string): Promise<Record<string, unknown>> {
    if (this.failure) return Promise.reject(this.failure);
    const queued = this.events.get(type)?.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(type);
        this.reject.delete(type);
        this.timers.delete(timer);
        reject(
          new Error(
            `notification fairness handshake ${type} timed out; received ${this.history.join(", ")}`,
          ),
        );
      }, 10_000);
      this.timers.add(timer);
      this.reject.set(type, reject);
      this.pending.set(type, (data) => {
        clearTimeout(timer);
        this.timers.delete(timer);
        this.pending.delete(type);
        this.reject.delete(type);
        resolve(data);
      });
    });
  }
  close(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.reject.clear();
  }
}

async function withTraffic<T>(
  urls: FairnessUrls,
  mode: TrafficRequest["mode"],
  run: (resources: TrafficResources) => Promise<T>,
): Promise<T> {
  const kernel =
    typeof document === "undefined"
      ? new URL("../browser/fs-worker.ts", import.meta.url)
      : new URL("/vfs-kernel.js", location.href);
  const fs = new SharedFilesystem({ storage: "memory", worker: kernel });
  await fs.ready();
  const connect = () => fs.fork();
  const watcherConnection = connect();
  const cells = new Int32Array(watcherConnection.sab, WORD_WATCH_CELLS_BASE * 4, 4);
  const watcher = new Worker(urls.watch, { type: "module" });
  const watcherNotices = new Notices(watcher);
  const wake = new Int32Array(new SharedArrayBuffer(4));
  const pipe = new PipeController({ capacity: 8, wake });
  const reader = pipe.retain(1, "read");
  const writer = pipe.retain(2, "write");
  const ring = createRing();
  const progress = new Int32Array(new SharedArrayBuffer(16));
  const producer = new Worker(urls.traffic, { type: "module" });
  const notices = new Notices(producer);
  let stopped = false;
  const stop = async () => {
    Atomics.store(progress, 0, 1);
    Atomics.store(progress, 2, 1);
    Atomics.notify(progress, 2);
    if (stopped) return;
    await notices.wait("stopped");
    stopped = true;
  };
  try {
    await fs.writeFile("/traffic", new Uint8Array([0]));
    watcher.postMessage(watcherConnection, [watcherConnection.port]);
    await watcherNotices.wait("ready");
    const connection = connect();
    producer.postMessage(
      {
        filesystem: connection,
        pipe: { reader: reader.handle(), writer: writer.handle() },
        ring,
        progress,
        mode,
      } satisfies TrafficRequest,
      [connection.port],
    );
    await notices.wait("ready");
    const start = async () => {
      Atomics.store(progress, 2, 1);
      Atomics.notify(progress, 2);
      await notices.wait("running");
    };
    return await run({ cells, ring, wake, progress, start, stop, connect });
  } finally {
    try {
      await stop();
    } finally {
      await producer.terminate();
      notices.close();
      reader.close();
      writer.close();
      pipe.dispose();
      watcher.postMessage("stop");
      await watcherNotices.wait("stopped");
      await watcher.terminate();
      watcherNotices.close();
      await fs.dispose();
    }
  }
}

interface FairnessUrls {
  watch: string;
  traffic: string;
  probe: string;
  helper: string;
  guest: string;
}
interface TrafficResources {
  cells: Int32Array;
  connect(): ReturnType<SharedFilesystem["fork"]>;
  ring: SharedArrayBuffer;
  wake: Int32Array;
  progress: Int32Array;
  start(): Promise<void>;
  stop(): Promise<void>;
}

async function relayFairness(urls: FairnessUrls, mode: "queued" | "empty") {
  return withTraffic(urls, mode, (resources) => relayTraffic(urls, mode, resources));
}

async function relayTraffic(
  urls: FairnessUrls,
  mode: "queued" | "empty",
  { cells, ring, wake, progress, start, stop }: TrafficResources,
) {
  const worker = new Worker(urls.probe, { type: "module" });
  const notices = new Notices(worker);
  const channel = new MessageChannel();
  const state = new Int32Array(new SharedArrayBuffer(NOTIFICATION_STATE_BYTES));
  let second: Awaited<ReturnType<typeof secondGuest>> | undefined;
  try {
    channel.port2.onmessage = ({ data }) => notices.accept(data);
    worker.postMessage({ id: 1, port: channel.port1, state }, [channel.port1]);
    channel.port2.postMessage({
      type: "arm",
      words: [
        { cells: cells, index: 3 },
        { cells: new RingReader(ring).notification, index: 0 },
        { cells: wake, index: 0 },
      ],
    });
    await notices.wait("armed");
    const sources = [cells, new RingReader(ring).notification, wake];
    const values = () => sources.map((cells, index) => Atomics.load(cells, index === 0 ? 3 : 0));
    // A blocked guest parks on the values it observed and parks again after every wake.
    const parker = notificationParker(
      state,
      (request) => channel.port2.postMessage(request),
      values,
    );
    const guest = reparkingGuest(state, () => void parker.park());
    // The relay answers a sync on the guest's own port after every earlier park on it.
    channel.port2.postMessage({ type: "probe-sync" });
    await notices.wait("synced");
    const before = await probe(worker, notices, "idle-before");
    worker.postMessage({ probe: "timer" });
    await notices.wait("entered");
    const quiet = await notices.wait("timer");
    check(
      before.registrations === 3 && quiet.registrations === 3,
      "idle relay rearmed without source news",
    );
    check(quiet.timers === 0 && Atomics.load(state, 0) === 0, "idle relay polled or published");
    const initialSources = values();
    second = await secondGuest(worker, sources);
    const sequence = Atomics.load(state, 0);
    // Hold the relay's source-wait completions, so a wake for this guest is in flight while
    // traffic and both probes make progress. Neither may stand in for the relay's publication.
    await probe(worker, notices, "hold");
    await start();
    await notices.wait("held-1");
    const initialRounds = Atomics.load(progress, 1);
    worker.postMessage({ probe: "timer" });
    await notices.wait("entered");
    worker.postMessage({ probe: "control" });
    const controlStart = performance.now();
    const control = await notices.wait("control");
    const controlMs = performance.now() - controlStart;
    const timer = await notices.wait("timer");
    await moved(progress, 1, initialRounds, "traffic made no further progress before release");
    check(Atomics.load(state, 0) === sequence, "relay published without a source completion");
    // Establish a waiter on guest 1's sequence word before draining so the held completion
    // must notify a real waiting agent, not merely write the sequence word.
    const waiter = Atomics.waitAsync(state, 0, sequence, 10_000);
    check(waiter.async, "guest 1 sequence changed before drain");
    // Deliver only the completions held so far; later ones stay held, so the wake must come
    // from a completion that was held through the probes.
    const drained = await probe(worker, notices, "drain");
    void waiter.value;
    const delivered = drained.delivered as Record<string, number>;
    const notified = drained.notified as Record<string, number>;
    check((delivered["1"] ?? 0) > 0, "relay held no source completion for this guest");
    check(Atomics.load(state, 0) !== sequence, "actual relay did not forward sustained traffic");
    check((notified["1"] ?? 0) > 0, "relay updated guest 1 sequence without notifying its waiter");
    await probe(worker, notices, "open");
    check(
      sources.every(
        (cells, index) => Atomics.load(cells, index === 0 ? 3 : 0) !== initialSources[index],
      ),
      "traffic missed a real source",
    );
    // Registrations per source are not checked: a park that finds a word already moved
    // publishes without registering, so under sustained traffic a source rearms only when it
    // changes and a later park finds everything quiet. Every source must still wake a parked
    // guest; the second guest checks that once traffic stops.
    Atomics.store(state, 1, 1);
    Atomics.add(state, 0, 1);
    Atomics.notify(state, 0);
    await guest.stopped;
    channel.port2.postMessage({ type: "dispose" });
    const disposeStart = performance.now();
    await notices.wait("disposed");
    const disposeMs = performance.now() - disposeStart;
    const disposed = Atomics.load(state, 0);
    worker.postMessage({ probe: "after-dispose" });
    await notices.wait("after-dispose");
    await stop();
    check(Atomics.load(state, 0) === disposed, "stale relay completion published after disposal");
    const coverage = await second.coverage();
    return {
      mode,
      rounds: Atomics.load(progress, 1),
      publications: disposed,
      control,
      controlMs,
      disposeMs,
      timer,
      delivered,
      notified,
      idle: quiet,
      coverage,
    };
  } finally {
    second?.close();
    Atomics.store(state, 1, 1);
    Atomics.notify(state, 0);
    channel.port1.close();
    channel.port2.close();
    await worker.terminate();
    notices.close();
  }
}

/** A second guest connection on the same relay Worker. It parks and parks again after every
 * wake throughout the traffic, like a real blocked guest; once traffic stops, each real
 * source changing alone must still wake it. */
async function secondGuest(worker: Worker, sources: readonly Int32Array[]) {
  const channel = new MessageChannel();
  const state = new Int32Array(new SharedArrayBuffer(NOTIFICATION_STATE_BYTES));
  const index = (source: number) => (source === 0 ? 3 : 0);
  const values = () => sources.map((cells, source) => Atomics.load(cells, index(source)));
  const armed = new Promise<unknown>((resolve) => {
    channel.port2.onmessage = ({ data }) => resolve(data);
  });
  worker.postMessage({ id: 2, port: channel.port1, state }, [channel.port1]);
  channel.port2.postMessage({
    type: "arm",
    words: sources.map((cells, source) => ({ cells, index: index(source) })),
  });
  check(
    ((await armed) as { type?: string }).type === "armed",
    "second relay connection did not arm",
  );
  const parker = notificationParker(state, (request) => channel.port2.postMessage(request), values);
  let synced: (() => void) | undefined;
  channel.port2.onmessage = ({ data }) => {
    if ((data as { type?: string }).type === "synced") synced?.();
  };
  /** Parks, then waits for the relay's in-order reply on this port. A park consumed in the
   * meantime (no source moves after traffic stops, so this is a failure) fails the check. */
  const activePark = async () => {
    const id = parker.park();
    const reply = new Promise<void>((resolve) => {
      synced = resolve;
    });
    channel.port2.postMessage({ type: "probe-sync" });
    await reply;
    check(
      Atomics.load(state, 2) === id,
      "second guest's park was consumed before its source changed",
    );
  };
  let running = true;
  const loop = (async () => {
    while (running) {
      const sequence = Atomics.load(state, 0);
      parker.park();
      // Timed: this page loop is not the relay under test.
      const waiting = Atomics.waitAsync(state, 0, sequence, 20);
      if (waiting.async) await waiting.value;
    }
  })();
  return {
    async coverage() {
      running = false;
      await loop;
      const woken: number[] = [];
      // Each source wakes the guest twice in a row: the second wake needs the relay to have
      // waited on that source again after the first, so a source left stuck fails here.
      for (const source of [0, 0, 1, 1, 2, 2]) {
        // Change the source only once the relay has handled this park and it is still active,
        // so the wake has to come through the relay's wait on that source.
        await activePark();
        const before = Atomics.load(state, 0);
        Atomics.add(sources[source]!, index(source), 1);
        Atomics.notify(sources[source]!, index(source));
        const waiting = Atomics.waitAsync(state, 0, before, 2000);
        if (waiting.async) await waiting.value;
        check(
          Atomics.load(state, 0) !== before,
          `source ${source} did not wake a guest that parked through the traffic`,
        );
        woken.push(source);
      }
      return { woken };
    },
    close() {
      running = false;
      Atomics.store(state, 1, 1);
      channel.port2.postMessage({ type: "dispose" });
      channel.port2.close();
    },
  };
}

function probe(worker: Worker, notices: Notices, name: string) {
  worker.postMessage({ probe: name });
  return notices.wait(name);
}

/** Parks once, then again only after a publication, until the fence closes. Like a blocked
 * guest, it never replaces a park whose wake is still in flight. */
function reparkingGuest(state: Int32Array, park: () => void) {
  const loop = async () => {
    while (!Atomics.load(state, 1)) {
      const sequence = Atomics.load(state, 0);
      park();
      await publishedOrFenced(state, sequence);
    }
  };
  return { stopped: loop() };
}

async function publishedOrFenced(state: Int32Array, sequence: number): Promise<void> {
  while (Atomics.load(state, 0) === sequence && !Atomics.load(state, 1)) {
    // Timed, because this page loop is not the relay under test and WebKit can lose untimed
    // async wakes; it rechecks without parking again.
    const waiting = Atomics.waitAsync(state, 0, sequence, 50);
    if (waiting.async) await waiting.value;
  }
}

/** Waits for `cells[index]` to move past `seen`. Timed rechecks cover WebKit's lost async
 * wakes; the attempt count only bounds a hang. */
async function moved(cells: Int32Array, index: number, seen: number, message: string) {
  for (let attempt = 0; attempt < 100 && Atomics.load(cells, index) === seen; attempt++) {
    const waiting = Atomics.waitAsync(cells, index, seen, 100);
    if (waiting.async) await waiting.value;
  }
  check(Atomics.load(cells, index) !== seen, message);
}

async function deadlineFairness(urls: FairnessUrls) {
  return withTraffic(urls, "filesystem", (resources) => deadlineTraffic(urls, resources));
}

async function deadlineTraffic(
  urls: FairnessUrls,
  { connect, ring, progress, start, stop }: TrafficResources,
) {
  const guest = new Worker(urls.guest, { type: "module" });
  const notices = new Notices(guest);
  let later: Worker | undefined;
  let laterNotices: Notices | undefined;
  const bridge = createNotificationBridge(urls.helper);
  const replacement = createNotificationBridge(urls.helper);
  const network = new RingWriter(ring);
  try {
    const connection = connect();
    guest.postMessage(
      {
        type: "init",
        mode: "deadline",
        filesystem: connection,
        ring,
        connection: bridge.connection,
      },
      [connection.port, bridge.connection.port],
    );
    await notices.wait("armed");
    await start();
    guest.postMessage({ type: "deadline" });
    await notices.wait("waiting");
    const deadline = await notices.wait("deadline");
    await stop();
    await bridge.dispose();
    await guest.terminate();
    notices.close();
    later = new Worker(urls.guest, { type: "module" });
    laterNotices = new Notices(later);
    const next = connect();
    later.postMessage(
      {
        type: "init",
        mode: "replacement",
        filesystem: next,
        ring,
        connection: replacement.connection,
      },
      [next.port, replacement.connection.port],
    );
    await laterNotices.wait("armed");
    await laterNotices.wait("replacement-waiting");
    // A late completion/cancel from the old scope must not close the new one.
    Atomics.add(bridge.connection.state, 0, 1);
    Atomics.notify(bridge.connection.state, 0);
    await bridge.dispose();
    await network.write(1, Kind.Head, new Uint8Array([123, 125]));
    await network.write(1, Kind.Data, new Uint8Array([81]));
    await laterNotices.wait("complete");
    return { deadline, rounds: Atomics.load(progress, 1), replacement: true };
  } finally {
    await bridge.dispose();
    await replacement.dispose();
    await guest.terminate();
    await later?.terminate();
    notices.close();
    laterNotices?.close();
    network.dispose();
  }
}

/** @browserEntry Loaded by the bounded notification browser runner. */
export async function notificationFairnessCases(urls: FairnessUrls) {
  const queued = await relayFairness(urls, "queued");
  const empty = await relayFairness(urls, "empty");
  const deadline = await deadlineFairness(urls);
  return { queued, empty, deadline };
}
