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
  /** Each live owner image's record, until the image settles or its process row goes. */
  readonly #images = new Map<
    number,
    { readonly pid: number; readonly record: NetworkEgress | undefined }
  >();
  readonly #imageKeys = new Map<number, Set<number>>();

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
    this.#images.set(imageKey, { pid, record: this.#processes.get(pid) });
    const keys = this.#imageKeys.get(pid);
    if (keys) keys.add(imageKey);
    else this.#imageKeys.set(pid, new Set([imageKey]));
  }

  /** Spawn admission: the source image's record, or none when the page has no such live image. */
  ofImage(imageKey: number): NetworkEgress | undefined {
    return this.#images.get(imageKey)?.record;
  }

  /**
   * The owner settled `imageKey` after exec or exit. Its spawns already arrived on the same
   * channel and captured their records, so later admissions cannot name it.
   */
  releaseImage(imageKey: number): void {
    const image = this.#images.get(imageKey);
    if (!image) return;
    this.#images.delete(imageKey);
    const keys = this.#imageKeys.get(image.pid);
    keys?.delete(imageKey);
    if (keys?.size === 0) this.#imageKeys.delete(image.pid);
  }

  /** Live image entries, for leak checks. */
  get imageCount(): number {
    return this.#images.size;
  }

  of(pid: number): NetworkEgress | undefined {
    return this.#processes.get(pid);
  }

  private forget(pid: number): void {
    this.#processes.delete(pid);
    for (const imageKey of this.#imageKeys.get(pid) ?? []) this.#images.delete(imageKey);
    this.#imageKeys.delete(pid);
  }
}
