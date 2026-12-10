import type { PipeRing } from "../../core/filesystem.js";
import type { PipeDirection } from "../../core/slot-kind.js";
import { SharedPipe, type PipeEndpoint, type PipeSharedHandle } from "../../proc/pipes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { PipeEndRetirement } from "../kernel/endpoint-holds.js";
import {
  ENDPOINT_POLL_NBYTES_SHIFT,
  EndpointIoOp,
  EndpointReadiness,
} from "../transport/lane-layout.js";

/** Where the kernel maps the pipes whose rings it holds: the page that attached them. */
export interface PipeRingSource {
  /**
   * The pipe's shared state, once the root of fs context `installer`, which installed an end of
   * it, attached it; `undefined` once nothing serves it.
   */
  map(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined>;
  /** The kernel no longer maps the pipe. */
  unmap(pipeId: string): void;
}

/** A held pipe end a relayed transfer goes to. */
export interface PipeRelayTarget {
  readonly ring: PipeRing;
  readonly direction: PipeDirection;
  /** The end's description (`CanonicalOfd.id`), a user of the pipe's mapping. */
  readonly descriptionId: bigint;
  /** The fs context whose lane installed the end. */
  readonly installer: number;
}

/** An `ENDPOINT_IO` reply: `res`, and how many bytes of the reply payload it filled. */
export interface RelayReply {
  readonly res: bigint;
  readonly replyBytes: number;
}

/** The page no longer serves a pipe whose ring reference the kernel must release. */
class PipeRingFault extends Error {
  constructor(pipeId: string) {
    super(`Pipe ${pipeId} is not served to the kernel, so a ring reference it holds leaked`);
    this.name = "PipeRingFault";
  }
}

interface MappedPipe {
  readonly pipe: Promise<SharedPipe | undefined>;
  /** Descriptions that may still relay through or release by this mapping. */
  readonly users: Set<bigint>;
}

/**
 * The kernel's side of the endpoint relay: it maps the pipes whose rings it holds for lanes,
 * moves bytes for a lane whose realm cannot map them, and releases a retired end's reference. A
 * pipe is mapped on first need and unmapped once no held description that touched it remains. The
 * page checks the installer of each map it is asked for, so descriptions that name a pipe the
 * kernel already maps share that mapping, and a refused map is asked again.
 */
export class PipeRingRelay {
  private readonly pipes = new Map<string, MappedPipe>();
  private readonly users = new Map<bigint, string>();

  constructor(private readonly source: PipeRingSource) {}

  /** Pipes the relay maps now. */
  get mapped(): number {
    return this.pipes.size;
  }

  /** One nonblocking transfer on `target`'s ring. */
  async serve(
    target: PipeRelayTarget,
    op: number,
    request: Uint8Array,
    count: number,
    reply: Uint8Array,
  ): Promise<RelayReply> {
    const pipe = await this.use(target);
    if (!pipe) throw new VfsErrnoError(Errno.ENOTSUP, "The pipe is not served to the kernel");
    return transfer(pipe.view(reservation(target)), op, request, count, reply);
  }

  /**
   * Release a retired end's ring reference once nothing pins the end. Rejects when the page no
   * longer serves the pipe, so the reference could not be released.
   */
  retire(retirement: PipeEndRetirement): Promise<void> {
    return this.release(retirement);
  }

  /** The kernel no longer holds description `descriptionId`'s ring. */
  ended(descriptionId: bigint): void {
    const pipeId = this.users.get(descriptionId);
    if (pipeId === undefined) return;
    this.users.delete(descriptionId);
    const mapped = this.pipes.get(pipeId);
    mapped?.users.delete(descriptionId);
    if (!mapped || mapped.users.size > 0) return;
    this.pipes.delete(pipeId);
    this.source.unmap(pipeId);
  }

  private async release(retirement: PipeEndRetirement): Promise<void> {
    try {
      const pipe = await this.use(retirement);
      if (!pipe) throw new PipeRingFault(retirement.ring.pipeId);
      await retirement.unpinned;
      pipe.release(reservation(retirement));
    } finally {
      this.ended(retirement.descriptionId);
    }
  }

  private use({
    ring,
    descriptionId,
    installer,
  }: PipeRelayTarget): Promise<SharedPipe | undefined> {
    const pipeId = ring.pipeId;
    const mapped = this.pipes.get(pipeId) ?? this.map(pipeId, installer);
    mapped.users.add(descriptionId);
    this.users.set(descriptionId, pipeId);
    return mapped.pipe;
  }

  /**
   * Ask the page for pipe `pipeId` on behalf of `installer`. A mapping it serves is shared by every
   * description that names the pipe until the last one ends. A refusal answers only the
   * descriptions already waiting on it and is not kept: the page refuses an installer, not a
   * pipe, so the next description that names the pipe asks again.
   */
  private map(pipeId: string, installer: number): MappedPipe {
    const users = new Set<bigint>();
    const pipe = this.source.map(pipeId, installer).then((handle) => {
      if (handle) return new SharedPipe(handle);
      this.refused(pipeId, users);
      return undefined;
    });
    const mapped = { pipe, users };
    this.pipes.set(pipeId, mapped);
    return mapped;
  }

  /** Forget the refused mapping whose descriptions are `users`, if it is still the current one. */
  private refused(pipeId: string, users: Set<bigint>): void {
    if (this.pipes.get(pipeId)?.users !== users) return;
    this.pipes.delete(pipeId);
    for (const descriptionId of users) this.users.delete(descriptionId);
  }
}

function reservation(target: PipeRelayTarget) {
  return {
    pipeId: target.ring.pipeId,
    pid: target.ring.pid,
    mode: target.direction,
    slot: target.ring.slot,
    incarnation: target.ring.incarnation,
  };
}

function transfer(
  end: PipeEndpoint,
  op: number,
  request: Uint8Array,
  count: number,
  reply: Uint8Array,
): RelayReply {
  if (op === EndpointIoOp.READ) {
    const result = end.tryRead([reply.subarray(0, Math.min(count, reply.byteLength))]);
    return { res: BigInt(result), replyBytes: Math.max(result, 0) };
  }
  if (op === EndpointIoOp.WRITE) return { res: BigInt(end.tryWrite([request])), replyBytes: 0 };
  if (op !== EndpointIoOp.POLL) throw new VfsErrnoError(Errno.EINVAL, `Unknown relay op ${op}`);
  const state = end.readiness();
  let bits = 0;
  if (state.readable) bits |= EndpointReadiness.READABLE;
  if (state.writable) bits |= EndpointReadiness.WRITABLE;
  if (state.hangup) bits |= EndpointReadiness.HANGUP;
  return {
    res: BigInt(bits) | (BigInt(state.nbytes ?? 0) << ENDPOINT_POLL_NBYTES_SHIFT),
    replyBytes: 0,
  };
}
