import type { PipeRing } from "../../core/filesystem.js"
import type { PipeDirection } from "../../core/slot-kind.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"

/** What a held endpoint is: a pipe end's ring, or a terminal endpoint the process owner keeps. */
export const HeldEndpointKind = objectFreeze({
  PIPE_RING: "pipe-ring",
  TERMINAL: "terminal",
} as const)

/**
 * A pipe end's ring a lane hands the kernel as it installs the end, and that lane's fs context. The
 * page maps the pipe once a notice from that context's root attached it.
 */
export interface PipeRingBinding {
  readonly ring: PipeRing
  readonly installer: number
}

/**
 * A terminal endpoint a lane hands the kernel as it installs it, and that lane's fs context. The
 * process owner keeps the endpoint's hold for the process epoch that context belongs to.
 */
export interface TerminalBinding {
  readonly endpointId: number
  readonly installer: number
}

/**
 * One hold of a pipe end's ring: the ring, its installer, the direction it reserves in, and the
 * hold's own id. Each descriptor table that holds a description's ring holds its own reference
 * under an id of its own, so a parent and the child it spawned, which share the description,
 * release and unmap independently.
 */
export type HeldPipeRing = PipeRingBinding & {
  readonly kind: typeof HeldEndpointKind.PIPE_RING
  readonly direction: PipeDirection
  /** This hold's id, from the description id space (`allocateDescriptionId`). */
  readonly holdId: bigint
}

/** An endpoint a descriptor table holds for its lanes. */
export type HeldEndpoint =
  | HeldPipeRing
  | (TerminalBinding & {
      readonly kind: typeof HeldEndpointKind.TERMINAL
      readonly holdId: bigint
    })

/** An endpoint the kernel releases: the process's last slot of it is gone. */
export type EndpointRetirement = HeldEndpoint & {
  /** Settles once no operation pins the endpoint, the moment its reference may go (T-I8). */
  readonly unpinned: Promise<void>
}

/** A pipe end whose ring the kernel releases. */
export type PipeEndRetirement = Extract<
  EndpointRetirement,
  { readonly kind: typeof HeldEndpointKind.PIPE_RING }
>

/** What a kernel that holds endpoints for its lanes does with them. */
export interface EndpointHoldHooks {
  /** Whether lanes may hand the kernel their endpoints: the page serves the kernel's requests. */
  holdsEndpoints(): boolean
  /** Release a retired endpoint's reference once it is unpinned. */
  retire(retirement: EndpointRetirement): Promise<void>
  /** The kernel no longer holds hold `holdId`'s endpoint and never releases it. */
  ended(holdId: bigint): void
  /**
   * One more reference on held pipe end `source`'s pipe for process `pid`, in `source`'s
   * direction, as the new hold `holdId`: the ring that reference names. A spawn child or an exec
   * successor whose table cloned the slot holds it, so its lanes reach the end through the relay
   * and its last close releases it. The ring's wake word is the source's, which the table copies.
   * Rejects with the kernel's errno when the pipe is not served or `pid` cannot reserve on it.
   */
  inherit(
    source: HeldPipeRing,
    pid: number,
    holdId: bigint,
  ): Promise<Omit<PipeRing, "directoryWake">>
}

/** The part of a held description these holds read. */
export interface HeldDescription {
  /** An operation in flight pins the description. */
  readonly pinned: boolean
  whenUnpinned(): Promise<void>
}

/** An endpoint the kernel told a closing lane to release. */
export interface EndpointRelease {
  /**
   * The lane never learned of this release or never acted on it: the kernel releases the endpoint
   * once it is unpinned, unless the process exited, whose revocation releases it.
   */
  reclaim(): void
}

interface Verdict {
  readonly held: boolean
  release: EndpointRelease | undefined
}

/**
 * The endpoints one process's descriptor table holds for its lanes: pipe-end rings and terminal
 * endpoints. A lane that installs one names the reference it owns; from then on the process's last
 * slot of that endpoint decides when the reference goes, whichever lane closes it. The closing lane
 * releases it itself when it holds it and nothing pins the endpoint; otherwise the kernel releases
 * it after the pins drop. Linux and gVisor tie a pipe's reader and writer counts, and a terminal's
 * last close, to the file's references the same way.
 *
 * A process epoch that ends (exit, or an exec predecessor) has its terminal holds released by the
 * process owner as it retires the epoch, so the kernel releases none of them then.
 */
export class EndpointHolds<D extends HeldDescription> {
  private readonly held = new Map<D, HeldEndpoint>()
  private verdict: Verdict | undefined
  /** The process exited: its pipe ends' revocation releases every ring it held. */
  private exited = false

  /**
   * `slotsOf` counts the slots of a description in the descriptor table these holds belong to,
   * staged or attached.
   */
  constructor(
    private readonly slotsOf: (description: D) => number,
    private readonly hooks: EndpointHoldHooks,
  ) {}

  /** Whether a new endpoint may be held now. */
  get accepting(): boolean {
    return this.hooks.holdsEndpoints()
  }

  hold(description: D, endpoint: HeldEndpoint): void {
    this.held.set(description, endpoint)
  }

  /** Whether the table holds `description`'s endpoint for its lanes. */
  holds(description: D): boolean {
    return this.held.has(description)
  }

  /** The ring a held pipe end's reads and writes go to, its installer and its hold id. */
  ring(description: D): HeldPipeRing | undefined {
    const held = this.held.get(description)
    return held?.kind === HeldEndpointKind.PIPE_RING ? held : undefined
  }

  /**
   * Run `run`, a request's closes and replacements, for a caller that holds (`held`) the endpoint
   * of any slot it closes; the endpoint the caller releases now, if any. A `run` that throws after
   * deciding one leaves it to the kernel, since its failed reply carries no verdict.
   */
  releasing(held: boolean, run: () => void): EndpointRelease | undefined {
    const outer = this.verdict
    const verdict: Verdict = { held, release: undefined }
    this.verdict = verdict
    try {
      run()
    } catch (error) {
      verdict.release?.reclaim()
      throw error
    } finally {
      this.verdict = outer
    }
    return verdict.release
  }

  /** One slot of `description` left the table. */
  unbound(description: D): void {
    const endpoint = this.held.get(description)
    if (endpoint === undefined || this.slotsOf(description) > 0) return
    this.held.delete(description)
    const verdict = this.verdict
    if (verdict?.held && !verdict.release && !description.pinned) {
      verdict.release = { reclaim: () => this.reclaim(description, endpoint) }
      this.hooks.ended(endpoint.holdId)
      return
    }
    void this.retire(description, endpoint)
  }

  /** Drop reservations that no slot in the final exec snapshot uses. */
  releaseUnused(): void {
    for (const description of this.held.keys()) this.unbound(description)
  }

  /**
   * The context retired (an exec predecessor, or a staged exec successor rolled back while its pid
   * lives on): release every held ring once unpinned. Its terminal holds go with the epoch in the
   * process owner.
   */
  retireAll(track?: (release: Promise<void>) => void): void {
    const held = Array.from(this.held)
    this.held.clear()
    for (const [description, endpoint] of held) {
      if (endpoint.kind === HeldEndpointKind.TERMINAL) this.hooks.ended(endpoint.holdId)
      else {
        const release = this.retire(description, endpoint)
        track?.(release)
      }
    }
  }

  /** The process exited: its endpoints are revoked with it, so none is released here. */
  forget(): void {
    this.exited = true
    const endpoints = Array.from(this.held.values())
    this.held.clear()
    for (const endpoint of endpoints) this.hooks.ended(endpoint.holdId)
  }

  private reclaim(description: HeldDescription, endpoint: HeldEndpoint): void {
    if (!this.exited) void this.retire(description, endpoint)
  }

  private retire(description: HeldDescription, endpoint: HeldEndpoint): Promise<void> {
    return this.hooks.retire({ ...endpoint, unpinned: description.whenUnpinned() })
  }
}
