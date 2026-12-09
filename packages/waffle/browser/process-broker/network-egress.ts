import { objectFreeze } from "../../proc/intrinsics/core.js";
import type { ProcessTable } from "../../proc/table.js";
import type { NetworkEgress } from "../net/outbound.js";

function snapshotEgress(egress: NetworkEgress): NetworkEgress {
  const { connect, datagram, resolve } = egress;
  return objectFreeze({
    ...(connect === undefined ? {} : { connect }),
    ...(datagram === undefined ? {} : { datagram }),
    ...(resolve === undefined ? {} : { resolve }),
  });
}

/**
 * The page-owned outbound authority of every process, like a Linux network namespace reference.
 * An accepted launch with an explicit record sets it, exec keeps it, and a spawned or forked child
 * takes the record of the image that issued it, captured when the page receives the spawn.
 * Records stay on the page; the router reads the caller's at each connect.
 */
export class ProcessEgress {
  /** The record each process runs with. Undefined value: it runs without egress. */
  readonly #processes = new Map<number, NetworkEgress | undefined>();
  /** Each accepted owner image's record, kept until its process row goes. */
  readonly #images = new Map<number, NetworkEgress | undefined>();
  readonly #imageKeys = new Map<number, number[]>();

  constructor(table: Pick<ProcessTable, "onRemove">) {
    table.onRemove((row) => this.forget(row.pid));
  }

  /**
   * The record a launch of `pid` would run with: its own explicit record, else the one the
   * process already holds (exec, or a child's inherited record). Nothing is published.
   */
  prepare(pid: number, launched: NetworkEgress | undefined): NetworkEgress | undefined {
    return launched === undefined ? this.#processes.get(pid) : snapshotEgress(launched);
  }

  /** Publish the record `pid` holds: an accepted launch's, or the one its spawn captured. */
  hold(pid: number, record: NetworkEgress | undefined): void {
    this.#processes.set(pid, record);
  }

  /** Name the accepted image `imageKey` of `pid` as a spawn source with the process's record. */
  acceptImage(imageKey: number, pid: number): void {
    this.#images.set(imageKey, this.#processes.get(pid));
    const keys = this.#imageKeys.get(pid);
    if (keys) keys.push(imageKey);
    else this.#imageKeys.set(pid, [imageKey]);
  }

  /** Spawn admission: the source image's record, or none when the page did not accept it. */
  ofImage(imageKey: number): NetworkEgress | undefined {
    return this.#images.get(imageKey);
  }

  of(pid: number): NetworkEgress | undefined {
    return this.#processes.get(pid);
  }

  private forget(pid: number): void {
    this.#processes.delete(pid);
    const keys = this.#imageKeys.get(pid) ?? [];
    for (let i = 0; i < keys.length; i++) this.#images.delete(keys[i]!);
    this.#imageKeys.delete(pid);
  }
}
