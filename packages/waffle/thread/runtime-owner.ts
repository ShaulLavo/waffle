import { MessageChannelConstructor } from "../proc/intrinsics/host.js";
import { captureProcessObserver, type ProcessObserver } from "../proc/observation.js";
import { createSharedControlAllocator } from "../memory/control.js";
import { ChargeState } from "../memory/shared-guest.js";
import {
  type RuntimeReservations,
  type SharedGuestAlias,
  type SharedGuestBacking,
  type BackingContinuation,
  type LaunchedTicket,
  GroupPlan,
} from "../memory/reservations.js";
import type { ThreadModuleDeclaration } from "../memory/declarations.js";
import { serializeOutcome } from "../proc/outcome.js";
import { workerProcessDirectoryId, type WorkerProcessTransport } from "../proc/worker-client.js";
import { ProcessExitKind, ProcessError, ProcessErrno, type ProcessContext } from "../proc/types.js";
import type { VfsConnection as FilesystemConnection } from "../vfs/runtime-bridge.js";
import {
  createThreadLaneOwner,
  ThreadWaitOwner,
  THREAD_GUEST_CONTROL_LAYOUT,
  type ThreadRequest,
} from "./lane.js";
import type { GuestEntry } from "./entry.js";
import type { GuestWorkerEvent, GuestWorkerRequest } from "./guest-worker.js";
import {
  GuestCommand,
  ThreadOp,
  type ThreadKey,
  type CallKey,
  type ThreadResult,
  ThreadResultKind,
} from "./protocol.js";
import type {
  ThreadLaunchOptions,
  ThreadServiceCommand,
  ThreadServiceEvent,
} from "./runtime-protocol.js";

interface Guest {
  readonly thread: ThreadKey;
  readonly worker: Worker;
  readonly alias: SharedGuestAlias;
  readonly control: BackingContinuation;
  readonly lane: ReturnType<typeof createThreadLaneOwner>;
  readonly wait: ThreadWaitOwner;
  readonly idle: ReturnType<typeof Promise.withResolvers<void>>;
  readonly ready: ReturnType<typeof Promise.withResolvers<"ready" | "closed">>;
  readonly siblingFs?: FilesystemConnection;
  phase: "starting" | "running" | "idle" | "stopped" | "retained";
  stopped?: Promise<void>;
}
/** The highest thread id an owner hands out. */
export const MAX_THREAD_ID = 0x1fffffff;

/**
 * The latest thread id an owner handed out; its next thread takes the id after it. Every cursor
 * starts at zero, so the initial guest takes thread id 1.
 */
export class ThreadIdCursor {
  #last = 0;
  get last(): number {
    return this.#last;
  }
  get exhausted(): boolean {
    return this.#last >= MAX_THREAD_ID;
  }
  take(): number {
    return ++this.#last;
  }
  /**
   * Continue after `last`, once the initial guest has its id: a thread id no lower than the
   * latest one, up to `MAX_THREAD_ID`.
   */
  skipTo(last: number): void {
    if (this.#last === 0) throw new RangeError("The initial guest takes thread id 1 first");
    if (!Number.isSafeInteger(last) || last < this.#last || last > MAX_THREAD_ID)
      throw new RangeError(`Thread ids cannot continue after ${last}`);
    this.#last = last;
  }
}

interface OwnerOptions {
  /** The owner's thread id cursor, unused so far; by default a fresh one. */
  readonly tids?: ThreadIdCursor;
  readonly context: ProcessContext;
  readonly transport: WorkerProcessTransport;
  readonly reservations: RuntimeReservations;
  readonly declaration: ThreadModuleDeclaration;
  readonly urls: ThreadLaunchOptions;
  connect(): FilesystemConnection;
  connectSibling?(): FilesystemConnection;
  detachSibling?(sibling: FilesystemConnection): void;
  filesystemFence(): Promise<void>;
  cleanup(): void;
  nativeReturned(): void;
  failed(error: unknown): void;
}
class NoThreadOwner {
  constructor(
    readonly cause: unknown,
    readonly rollback: () => Promise<void>,
  ) {}
}
/** Lifecycle of the aggregate owner. `Debt` means a failure left its backing charged. */
const OwnerPhase = {
  Open: "open",
  Draining: "draining",
  Stopped: "stopped",
  Debt: "debt",
} as const;
type OwnerPhase = (typeof OwnerPhase)[keyof typeof OwnerPhase];
const capacities = new WeakMap<RuntimeReservations, { processes: number; guests: number }>();
/** Page-only owner. The sole ledger owns bytes; this counter bounds admitted actors. */
export class RuntimeThreadOwner {
  private readonly observer: ProcessObserver;
  private readonly backing: SharedGuestBacking;
  private readonly serviceAlias: SharedGuestAlias;
  private readonly service: Worker;
  private readonly serviceTicket: LaunchedTicket;
  private readonly directory: string;
  private readonly guests = new Map<number, Guest>();
  private readonly starting = new Map<number, SharedGuestAlias>();
  private readonly rollbacks = new Set<Promise<void>>();
  private readonly calls = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<ThreadResult>>
  >();
  private readonly controls = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();
  private readonly serviceReady = Promise.withResolvers<void>();
  private readonly capacity: { processes: number; guests: number };
  private sequence = 0;
  private readonly tids: ThreadIdCursor;
  private phase: OwnerPhase = OwnerPhase.Open;
  private fencing?: Promise<void>;
  private stopping?: Promise<void>;
  private serviceFailure: unknown;
  private serviceSafe = false;
  private readonly nativeWorkers = new Set<Worker>();
  private nativeClosed = false;
  private nativePublished = false;

  static async create(options: OwnerOptions): Promise<RuntimeThreadOwner | undefined> {
    try {
      return new RuntimeThreadOwner(options);
    } catch (error) {
      if (!(error instanceof NoThreadOwner)) throw error;
      options.failed(error.cause);
      await error.rollback();
    }
  }

  private constructor(private readonly options: OwnerOptions) {
    const { reservations, context, transport } = options;
    this.tids = options.tids ?? new ThreadIdCursor();
    if (this.tids.last !== 0) throw new RangeError("A thread owner starts from an unused cursor");
    this.observer = captureProcessObserver(context.observation);
    this.directory = workerProcessDirectoryId(transport);
    this.capacity = capacities.get(reservations) ?? { processes: 0, guests: 0 };
    capacities.set(reservations, this.capacity);
    this.backing = this.createBacking();
    try {
      this.serviceAlias = this.backing.alias({ kind: "service", incarnation: context.pid });
    } catch (error) {
      throw new NoThreadOwner(error, () => this.rollbackBacking());
    }
    const ticket = this.admitService();
    let worker: Worker | undefined;
    let connection: FilesystemConnection | undefined;
    try {
      connection = options.connect();
      worker = this.createNativeWorker(options.urls.serviceWorkerUrl);
      this.service = worker;
      this.serviceTicket = ticket.launched();
      this.capacity.processes++;
      worker.onmessage = ({ data }: MessageEvent<ThreadServiceEvent>) => this.receiveService(data);
      worker.onerror = (event) => {
        event.preventDefault();
        this.fail(new Error(event.message));
      };
    } catch (error) {
      if (worker) {
        this.backing.fail(error);
        ticket.launched().failed([error]);
        throw error;
      }
      throw new NoThreadOwner(error, () =>
        this.rollbackBacking(() => {
          connection?.port.close();
          ticket.abort();
        }),
      );
    }
    try {
      const memory = this.serviceAlias.transfer().memory;
      worker.postMessage(
        {
          kind: "thread-service",
          directory: this.directory,
          pid: context.pid,
          memory,
          filesystem: connection,
          transport,
          controlGrant: ticket.control,
        } satisfies ThreadServiceCommand,
        [connection.port],
      );
    } catch (error) {
      this.fail(error);
    }
    void this.startInitial().catch((error) => this.fail(error));
    context.registerRevocation(() => this.terminal());
    if (this.winner()) this.terminal();
  }
  private winner() {
    const observed = this.observer.read();
    return observed.kind === "selected" ? observed.result : null;
  }
  private createBacking(): SharedGuestBacking {
    try {
      if (this.capacity.processes >= 2) throw new Error("thread process capacity exhausted");
      return this.options.reservations.sharedGuests.create({
        owner: {
          directory: this.directory,
          pid: this.options.context.pid,
          generation: this.options.context.generation,
        },
        ...this.options.declaration,
      });
    } catch (error) {
      throw new NoThreadOwner(error, async () => {
        await this.options.filesystemFence();
        this.options.cleanup();
      });
    }
  }
  private admitService() {
    try {
      return this.ticket(this.serviceAlias, true);
    } catch (error) {
      throw new NoThreadOwner(error, () =>
        this.rollbackBacking(() => this.serviceAlias.abortBeforeTransfer()),
      );
    }
  }
  private async rollbackBacking(abort?: () => void): Promise<void> {
    try {
      abort?.();
      const winner = this.winner();
      if (!winner) throw new Error("unstarted thread has no terminal outcome");
      this.backing.seal(winner);
      await this.backing.fence({ kind: "no-agent" });
      await this.options.filesystemFence();
      this.options.cleanup();
      if (this.backing.retire().kind !== ChargeState.AwaitingCollection)
        throw new Error("unstarted thread backing did not retire");
    } catch (error) {
      this.backing.fail(error);
      throw error;
    }
  }
  private async startInitial(): Promise<void> {
    await deadline(this.serviceReady.promise, "thread service ready");
    if (this.phase !== OwnerPhase.Open || this.winner()) return;
    const guest = this.launch({ kind: "initial" });
    if (!guest) {
      this.options.context.startFailed(
        new ProcessError(ProcessErrno.AGAIN, "initial thread admission failed"),
      );
      this.terminal();
      return;
    }
    await deadline(guest.ready.promise, "initial thread ready");
  }
  private ticket(alias: SharedGuestAlias, connection: boolean) {
    return this.options.reservations.admit({
      pid: this.options.context.pid,
      executable: this.options.context.request.executable,
      guest: {
        kind: "shared-alias",
        alias,
        owner: {
          directory: this.directory,
          pid: this.options.context.pid,
          generation: this.options.context.generation,
        },
      },
      group: GroupPlan.NONE,
      connection,
      controls: true,
    });
  }
  private fail(error: unknown): void {
    if (this.phase === OwnerPhase.Debt || this.phase === OwnerPhase.Stopped) return;
    this.serviceFailure = error;
    this.backing.fail(error);
    this.phase = OwnerPhase.Debt;
    this.serviceReady.reject(error);
    for (const call of this.calls.values()) call.reject(error);
    for (const control of this.controls.values()) control.reject(error);
    this.options.failed(error);
    this.terminal();
  }
  private receiveService(event: ThreadServiceEvent): void {
    if (event.kind === "control-allocation")
      return this.serviceTicket.controlAllocated(event.buffer);
    if (event.kind === "service-error") return this.fail(new Error(event.message));
    if (event.kind === "service-ready") return this.serviceReady.resolve();
    if (event.kind === "result") {
      this.calls.get(event.id)?.resolve(event.result);
      this.calls.delete(event.id);
      return;
    }
    this.controls.get(event.id)?.resolve();
    this.controls.delete(event.id);
  }
  private async control(kind: "drain" | "dispose"): Promise<void> {
    if (this.serviceFailure) throw this.serviceFailure;
    const id = ++this.sequence;
    const result = Promise.withResolvers<void>();
    this.controls.set(id, result);
    this.service.postMessage({ kind, id } satisfies ThreadServiceCommand);
    await deadline(result.promise, `thread service ${kind}`);
  }
  private async dispatch(call: CallKey, request: ThreadRequest): Promise<ThreadResult> {
    if (this.phase !== OwnerPhase.Open) return { kind: ThreadResultKind.ERROR, errno: 11 };
    const continuation = this.backing.continuation({
      thread: { ...call.thread, generation: this.options.context.generation },
      sequence: call.sequence,
    });
    try {
      if (request.kind === ThreadOp.Spawn) {
        const tid = this.tids.last + 1;
        const guest = this.launch({ kind: "secondary", tid, startArg: request.startArg });
        if (!guest) return { kind: ThreadResultKind.ERROR, errno: 6 };
        const ready = await deadline(guest.ready.promise, "thread ready");
        if (ready !== "ready") return { kind: ThreadResultKind.ERROR, errno: 11 };
        if (this.phase !== OwnerPhase.Open || this.winner())
          return { kind: ThreadResultKind.ERROR, errno: 11 };
        this.enter(guest);
        return { kind: ThreadResultKind.OK, value: tid };
      }
      const id = ++this.sequence;
      const result = Promise.withResolvers<ThreadResult>();
      this.calls.set(id, result);
      this.service.postMessage({ kind: "call", call, request, id } satisfies ThreadServiceCommand);
      return await result.promise;
    } finally {
      await continuation.settle(() => {});
    }
  }
  private launch(entry: GuestEntry): Guest | undefined {
    if (this.phase !== OwnerPhase.Open || this.winner()) return;
    if (
      this.guests.size + this.starting.size >= 4 ||
      this.capacity.guests >= 8 ||
      this.tids.exhausted
    )
      return;
    const thread = {
      directory: this.directory,
      pid: this.options.context.pid,
      generation: this.options.context.generation,
      tid: this.tids.take(),
    };
    const alias = this.backing.alias({ kind: "guest", thread });
    let ticket: ReturnType<RuntimeThreadOwner["ticket"]>;
    try {
      ticket = this.ticket(alias, false);
    } catch {
      alias.abortBeforeTransfer();
      return;
    }
    this.starting.set(thread.tid, alias);
    this.capacity.guests++;
    let worker: Worker | undefined;
    let channel: MessageChannel | undefined;
    let control: BackingContinuation | undefined;
    let posted = false;
    let siblingFs: FilesystemConnection | undefined;
    let siblingTransferred = false;
    try {
      channel = new MessageChannelConstructor();
      worker = this.createNativeWorker(this.options.urls.guestWorkerUrl);
      const launched = ticket.launched();
      if (this.phase !== OwnerPhase.Open || this.winner())
        throw new Error("thread admission sealed during construction");
      if (this.options.connectSibling) {
        siblingFs = this.options.connectSibling();
        this.service.postMessage(
          {
            kind: "thread-lane",
            tid: thread.tid,
            filesystem: siblingFs,
          } satisfies ThreadServiceCommand,
          [siblingFs.port],
        );
        siblingTransferred = true;
      }
      const allocate = createSharedControlAllocator(ticket.control, (buffer) =>
        launched.controlAllocated(buffer),
      );
      const waits = new Int32Array(allocate(THREAD_GUEST_CONTROL_LAYOUT.waits));
      const signal = allocate(THREAD_GUEST_CONTROL_LAYOUT.signal);
      const reply = allocate(THREAD_GUEST_CONTROL_LAYOUT.reply);
      const route = this.backing.continuation({ thread, sequence: 0 });
      control = route;
      const memory = alias.transfer().memory;
      const lane = createThreadLaneOwner({
        thread,
        lane: { port: channel.port1, reply },
        dispatcher: { dispatch: (call, request) => this.dispatch(call, request) },
        terminal: () => this.phase !== OwnerPhase.Open,
        failed: (error) => this.fail(error),
      });
      const wait = new ThreadWaitOwner({
        thread,
        memory,
        waits,
        terminal: () => !!this.winner(),
        retain: (registration) => route.retain(registration.buffer),
        failed: (error) => {
          route.failed(error);
          this.fail(error);
        },
      });
      const guest: Guest = {
        thread,
        alias,
        worker,
        control: route,
        lane,
        wait,
        idle: Promise.withResolvers<void>(),
        ready: Promise.withResolvers<"ready" | "closed">(),
        ...(siblingFs ? { siblingFs } : {}),
        phase: "starting",
      };
      // A bootstrap error can precede the fence that joins this original promise.
      void guest.idle.promise.catch(() => {});
      this.guests.set(thread.tid, guest);
      this.starting.delete(thread.tid);
      worker.onmessage = ({ data }: MessageEvent<GuestWorkerEvent>) =>
        this.receiveGuest(guest, data);
      worker.onerror = (event) => {
        event.preventDefault();
        guest.phase = "retained";
        guest.idle.reject(new Error(event.message));
        this.fail(new Error(event.message));
      };
      posted = true;
      worker.postMessage(
        {
          module: this.options.context.module,
          memory,
          thread,
          entry,
          outcome: serializeOutcome(this.options.context.outcome),
          observation: this.options.transport,
          signal,
          waits: waits.buffer,
          lane: { port: channel.port2, reply },
          args: this.options.context.request.argv,
          env: this.options.context.request.env,
        } satisfies GuestWorkerRequest,
        [channel.port2],
      );
      return guest;
    } catch (error) {
      if (posted) {
        this.fail(error);
        return;
      }
      const cleanup = () => {
        channel?.port1.close();
        channel?.port2.close();
        if (siblingFs) {
          if (!siblingTransferred) siblingFs.port.close();
          this.options.detachSibling?.(siblingFs);
          if (siblingTransferred && !this.serviceSafe) {
            this.service.postMessage({
              kind: "retire-lane",
              tid: thread.tid,
            } satisfies ThreadServiceCommand);
          }
        }
      };
      if (!worker) {
        cleanup();
        ticket.abort();
        this.starting.delete(thread.tid);
        this.capacity.guests--;
        return;
      }
      const constructed = worker;
      const idle = () => {};
      const rollback = Promise.resolve().then(async () => {
        await control?.settle(cleanup);
        await alias.stop({
          idle,
          terminate: () => this.stopNativeWorker(constructed),
          cleanup,
        });
        this.starting.delete(thread.tid);
        this.capacity.guests--;
      });
      this.rollbacks.add(rollback);
      void rollback.then(
        () => this.rollbacks.delete(rollback),
        (failure) => this.fail(failure),
      );
      return;
    }
  }

  private enter(guest: Guest): void {
    if (this.phase !== OwnerPhase.Open || this.winner()) return;
    guest.phase = "running";
    guest.worker.postMessage({ kind: GuestCommand.ENTER });
  }
  private receiveGuest(guest: Guest, event: GuestWorkerEvent): void {
    if (!sameThread(guest.thread, event.thread) || guest.phase === "stopped") return;
    guest.wait.receive(event);
    if (event.kind === "ready") {
      guest.ready.resolve("ready");
      if (guest.thread.tid === 1) this.enter(guest);
      return;
    }
    if (event.kind === "process-terminal") {
      this.terminal();
      const winner = this.winner();
      if (winner?.kind === ProcessExitKind.SIGNALED)
        this.options.context.defaultSignal(winner.code);
      else if (winner?.kind === ProcessExitKind.START_FAILED)
        this.options.context.startFailed(new Error("thread guest startup failed"));
      else if (winner) this.options.context.exit(winner.code);
      return;
    }
    if (event.kind !== "host-idle") return;
    guest.phase = "idle";
    guest.worker.onmessage = null;
    void guest.control
      .settle(() => guest.lane.retire())
      .then(
        () => {
          guest.idle.resolve();
          if (this.phase === OwnerPhase.Open)
            void this.stopGuest(guest).catch((error) => this.fail(error));
        },
        (error) => {
          guest.idle.reject(error);
          this.fail(error);
        },
      );
  }
  terminal(): void {
    const winner = this.winner();
    if (!winner) return;
    this.backing.seal(winner);
    if (this.phase === OwnerPhase.Open) this.phase = OwnerPhase.Draining;
    for (const guest of this.guests.values()) {
      guest.ready.resolve("closed");
      guest.wait.beginTerminal();
      guest.worker.postMessage({ kind: GuestCommand.CLOSE });
      void guest.lane.retire().catch((error) => this.fail(error));
    }
  }
  fence(): Promise<void> {
    return (this.fencing ??= Promise.resolve().then(() => this.safety()));
  }
  private async safety(): Promise<void> {
    try {
      this.terminal();
      await this.backing.fence({
        kind: "service",
        alias: this.serviceAlias,
        drain: async () => {
          await this.control("drain");
          await Promise.all(this.rollbacks);
          await Promise.all(
            Array.from(this.guests.values(), (guest) =>
              deadline(guest.idle.promise, "guest host-idle"),
            ),
          );
        },
        filesystem: () => this.options.filesystemFence(),
        dispose: () => this.control("dispose"),
      });
      this.serviceSafe = true;
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }
  private createNativeWorker(url: string | URL): Worker {
    if (this.nativeClosed) throw new Error("thread native admission is closed");
    const worker = new Worker(url, { type: "module" });
    this.nativeWorkers.add(worker);
    return worker;
  }
  private stopNativeWorker(worker: Worker): void | Promise<void> {
    const returned = () => {
      this.nativeWorkers.delete(worker);
      this.publishNativeReturn();
    };
    const terminate: (this: Worker) => void | Promise<void> = worker.terminate;
    const pending = terminate.call(worker);
    if (pending) return pending.then(returned);
    returned();
  }
  private publishNativeReturn(): void {
    if (!this.nativeClosed || this.nativeWorkers.size || this.nativePublished) return;
    this.options.nativeReturned();
    this.nativePublished = true;
  }
  private stopGuest(guest: Guest): Promise<void> {
    return (guest.stopped ??= guest.alias
      .stop({
        idle: () => deadline(guest.idle.promise, "guest host-idle"),
        terminate: () => this.stopNativeWorker(guest.worker),
        cleanup: () => {
          guest.worker.onmessage = null;
          guest.worker.onerror = null;
        },
      })
      .then(() => {
        if (guest.siblingFs) {
          this.options.detachSibling?.(guest.siblingFs);
          if (!this.serviceSafe) {
            this.service.postMessage({
              kind: "retire-lane",
              tid: guest.thread.tid,
            } satisfies ThreadServiceCommand);
          }
        }
        guest.phase = "stopped";
        this.guests.delete(guest.thread.tid);
        this.capacity.guests--;
      }));
  }
  stop(): Promise<void> {
    return (this.stopping ??= Promise.resolve().then(() => this.stopAll()));
  }
  private async stopAll(): Promise<void> {
    this.nativeClosed = true;
    if (this.phase === OwnerPhase.Open) this.phase = OwnerPhase.Draining;
    this.publishNativeReturn();
    const errors: unknown[] = [];
    try {
      await this.fence();
    } catch (error) {
      errors.push(error);
    }
    const results = await Promise.allSettled(
      Array.from(this.guests.values(), (guest) => this.stopGuest(guest)),
    );
    for (const result of results) if (result.status === "rejected") errors.push(result.reason);
    try {
      await this.serviceAlias.stop({
        idle: () => this.fence(),
        terminate: () => {
          if (!this.serviceSafe) throw new Error("service safety fence has not passed");
          return this.stopNativeWorker(this.service);
        },
        cleanup: () => {
          this.service.onmessage = null;
          this.service.onerror = null;
        },
      });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      this.backing.fail(errors);
      throw new AggregateError(errors, "thread aggregate stop failed");
    }
    try {
      this.options.cleanup();
      if (this.backing.retire().kind !== ChargeState.AwaitingCollection)
        throw new Error("thread backing did not retire");
    } catch (error) {
      this.backing.fail(error);
      throw error;
    }
    this.capacity.processes--;
    this.phase = OwnerPhase.Stopped;
  }
}
function sameThread(a: ThreadKey, b: unknown): boolean {
  return (
    !!b &&
    typeof b === "object" &&
    "directory" in b &&
    "pid" in b &&
    "tid" in b &&
    a.directory === b.directory &&
    a.pid === b.pid &&
    a.tid === b.tid
  );
}
function deadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} deadline`)), 5000);
    }),
  ]).finally(() => clearTimeout(timer));
}
