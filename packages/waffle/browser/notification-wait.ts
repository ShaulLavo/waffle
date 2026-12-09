import type { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import type { ProcessABI, PollSubscription } from "../proc/abi.js";
import type { NetHost } from "./net/host.js";
import { WATCH_CELL_SEQ } from "../vfs/transport/lane-layout.js";
import {
  NOTIFICATION_WAIT_CLOSED,
  NotificationCell,
  NotificationFence,
  NotificationPark,
  NotificationRelayType,
  type NotificationWaitClosed,
} from "./notification-layout.js";
import type {
  NotificationConnection,
  NotificationRelayReply,
  NotificationRelayRequest,
  NotificationWord,
} from "./notification-relay.js";
import {
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
  atomicsWaitAsync,
  Int32ArrayConstructor,
  reflectApply,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "../proc/intrinsics.js";

const now = performance.now.bind(performance);
const maximum = Math.max;
const minimum = Math.min;
const post = MessagePort.prototype.postMessage;
const close = MessagePort.prototype.close;

/** Lifecycle of a notification scope: arming and armed are the two steps of attaching its bridge. */
const NotificationStatus = {
  open: "open",
  arming: "arming",
  armed: "armed",
  closed: "closed",
} as const;
type NotificationStatus = (typeof NotificationStatus)[keyof typeof NotificationStatus];

interface NotificationSample {
  readonly sequence: number;
  readonly filesystem: number;
  readonly network: number | undefined;
  readonly process: number | undefined;
}

type NotificationWaitResult = "ok" | "not-equal" | "timed-out" | NotificationWaitClosed;

export interface NotificationWaitSet {
  readonly covered: boolean;
  readonly disposed: boolean;
  sample(): NotificationSample;
  wait(observed: NotificationSample, deadline: number): NotificationWaitResult;
  setProcessSubscriptions(subscriptions: readonly PollSubscription[]): void;
  dispose(): void;
}

export interface NotificationSources {
  readonly network?: NetHost;
  readonly process?: ProcessABI;
  readonly subscriptions?: readonly PollSubscription[];
}

function word(cells: Int32Array, index = 0): NotificationWord {
  return { cells, index };
}

function generation(source: NotificationWord | undefined): number | undefined {
  return source ? atomicsLoad(source.cells, source.index) : undefined;
}

function filesystemWord(fs: VfsRuntimeClient): NotificationWord {
  return word(fs.watches.cells, WATCH_CELL_SEQ);
}

function sequenceView(state: Int32Array): Int32Array {
  return new Int32ArrayConstructor(typedArrayBuffer(state), typedArrayByteOffset(state), 1);
}

/** One bridge and one wait set per guest. The broker owns its external lifetime. */
export class NotificationWaitScope {
  private status: NotificationStatus = NotificationStatus.open;
  private detachNetwork: (() => void) | undefined;
  private readonly wake: Int32Array;
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;
  private rejectArm: ((error: Error) => void) | undefined;
  private cleanupError: { error: unknown } | undefined;
  private readonly send: (request: NotificationRelayRequest) => void;

  constructor(
    private readonly connection: NotificationConnection,
    private readonly fs: VfsRuntimeClient,
  ) {
    this.wake = sequenceView(connection.state);
    this.send = (request) => reflectApply(post, connection.port, [request]);
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    void this.observeLifetime();
  }

  get closed(): Promise<void> {
    return this.closedPromise;
  }

  private async observeLifetime(): Promise<void> {
    while (this.status !== NotificationStatus.closed) {
      const seen = atomicsLoad(this.wake, NotificationCell.Sequence);
      if (atomicsLoad(this.connection.state, NotificationCell.Fence)) break;
      const waiting = atomicsWaitAsync(this.wake, NotificationCell.Sequence, seen);
      if (waiting.async) await waiting.value;
    }
    try {
      this.dispose();
    } catch {
      /* The disposing owner receives the retained cleanup error. */
    }
  }

  async arm(sources: NotificationSources = {}): Promise<NotificationWaitSet> {
    if (this.status !== NotificationStatus.open) throw new Error("notification scope is not open");
    this.status = NotificationStatus.arming;
    try {
      const filesystem = filesystemWord(this.fs);
      const network = sources.network ? word(sources.network.notification) : undefined;
      const registration = sources.process?.registerPoll(sources.subscriptions ?? [], "shared");
      const process = registration?.wake ? word(registration.wake) : undefined;
      const words = [filesystem];
      if (network) words.push(network);
      if (process) words.push(process);
      this.detachNetwork = sources.network?.registerNotificationSink(this.wake);
      await this.armRelay(words);
      if (atomicsLoad(this.connection.state, NotificationCell.Fence))
        throw new Error("notification scope closed during arming");
      this.status = NotificationStatus.armed;
      return this.waitSet(
        filesystem,
        network,
        process,
        sources,
        registration?.covered ?? !sources.process,
      );
    } catch (error) {
      try {
        this.dispose();
      } catch {
        /* Preserve the startup error; dispose retains its own error. */
      }
      throw error;
    }
  }

  private armRelay(words: readonly NotificationWord[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.rejectArm = reject;
      this.connection.port.onmessage = ({ data }: MessageEvent<NotificationRelayReply>) => {
        this.rejectArm = undefined;
        if (data.type === NotificationRelayType.Error) reject(new Error(data.message));
        else resolve();
      };
      this.send({ type: NotificationRelayType.Arm, words });
    });
  }

  private waitSet(
    filesystem: NotificationWord,
    network: NotificationWord | undefined,
    process: NotificationWord | undefined,
    sources: NotificationSources,
    initialCoverage: boolean,
  ): NotificationWaitSet {
    let covered = initialCoverage;
    // The relay waits on the source words only while this guest is parked. Every wait attempt
    // posts a fresh park id, stored in state[2] while the guest is blocked; the relay publishes
    // only by consuming it. Ids are never reactivated, so a relay that fails to claim one can
    // drop it without stranding a sleeping guest.
    const active = this.connection.state;
    let nextPark = 1;
    const park = (observed: NotificationSample): void => {
      const values = parkValues(observed, network !== undefined, process !== undefined);
      const id = nextPark;
      nextPark = nextPark === 0x7fffffff ? 1 : nextPark + 1;
      atomicsStore(active, NotificationCell.ActivePark, id);
      this.send({ type: NotificationRelayType.Park, id, values });
    };
    const retire = () => atomicsStore(active, NotificationCell.ActivePark, NotificationPark.None);
    const disposed = () =>
      this.status === NotificationStatus.closed ||
      atomicsLoad(this.connection.state, NotificationCell.Fence) !== NotificationFence.Open;
    const sample = (): NotificationSample => ({
      sequence: atomicsLoad(this.wake, NotificationCell.Sequence),
      filesystem: atomicsLoad(filesystem.cells, filesystem.index),
      network: generation(network),
      process: generation(process),
    });
    return {
      get covered() {
        return covered;
      },
      get disposed() {
        return disposed();
      },
      sample,
      wait: (observed, deadline) => {
        // Disposal stores the fence before it moves the sequence, so any sequence change it
        // caused is seen together with the fence: every return reports "closed" first.
        const settled = (result: NotificationWaitResult): NotificationWaitResult =>
          disposed() ? NOTIFICATION_WAIT_CLOSED : result;
        if (disposed()) return NOTIFICATION_WAIT_CLOSED;
        if (changed(observed, sample())) return settled("not-equal");
        const remaining = deadline === Infinity ? Infinity : maximum(0, deadline - now());
        if (remaining === 0) return settled("timed-out");
        try {
          park(observed);
        } catch {
          // An unreachable relay cannot wake this guest: close the set instead of sleeping.
          retire();
          this.cleanupStep(() => this.dispose());
          return NOTIFICATION_WAIT_CLOSED;
        }
        // Recheck after activating the park: a change the relay saw while it was inactive is
        // visible here, so the relay dropping that park loses nothing.
        if (changed(observed, sample())) {
          retire();
          return settled("not-equal");
        }
        const result = atomicsWait(
          this.wake,
          NotificationCell.Sequence,
          observed.sequence,
          covered ? remaining : minimum(remaining, 10),
        );
        retire();
        return settled(result);
      },
      setProcessSubscriptions(subscriptions) {
        covered =
          sources.process?.registerPoll(subscriptions, "shared").covered ??
          subscriptions.length === 0;
      },
      dispose: () => this.dispose(),
    };
  }

  dispose(): void {
    if (this.status === NotificationStatus.closed) {
      if (this.cleanupError) throw this.cleanupError.error;
      return;
    }
    this.status = NotificationStatus.closed;
    const detach = this.detachNetwork;
    const reject = this.rejectArm;
    this.detachNetwork = undefined;
    this.rejectArm = undefined;
    const steps = [
      () => atomicsStore(this.connection.state, NotificationCell.Fence, NotificationFence.Closed),
      () => detach?.(),
      () => reject?.(new Error("notification scope closed during arming")),
      () => this.send({ type: NotificationRelayType.Dispose }),
      () => reflectApply(close, this.connection.port, []),
      () => atomicsAdd(this.wake, NotificationCell.Sequence, 1),
      () => atomicsNotify(this.wake, NotificationCell.Sequence),
      () => this.resolveClosed(),
    ];
    for (const step of steps) this.cleanupStep(step);
    if (this.cleanupError) throw this.cleanupError.error;
  }

  private cleanupStep(step: () => unknown): void {
    try {
      step();
    } catch (error) {
      this.cleanupError ??= { error };
    }
  }
}

/** Values in armed word order: filesystem, then network and process when armed. */
function parkValues(sample: NotificationSample, network: boolean, process: boolean): number[] {
  const filesystem = sample.filesystem;
  if (network && process) return [filesystem, sample.network!, sample.process!];
  if (network) return [filesystem, sample.network!];
  if (process) return [filesystem, sample.process!];
  return [filesystem];
}

function changed(before: NotificationSample, after: NotificationSample): boolean {
  return (
    before.sequence !== after.sequence ||
    before.filesystem !== after.filesystem ||
    before.network !== after.network ||
    before.process !== after.process
  );
}
