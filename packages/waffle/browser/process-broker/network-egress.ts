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
 * The page-owned outbound authority of every launched process, like a Linux network namespace
 * reference: a trusted launch sets it, exec keeps it, and spawned and forked children inherit
 * their parent's. Records stay on the page; the router reads the caller's at each connect.
 */
export class ProcessEgress {
  /** Absent: never launched. Undefined value: launched without egress. */
  readonly #records = new Map<number, NetworkEgress | undefined>();

  constructor(private readonly table: Pick<ProcessTable, "get" | "onRemove">) {
    table.onRemove((record) => this.#records.delete(record.pid));
  }

  /** Bind the record `pid` runs with from this launch on and return it. */
  bind(pid: number, launched: NetworkEgress | undefined): NetworkEgress | undefined {
    const record = launched === undefined ? this.inherited(pid) : snapshotEgress(launched);
    this.#records.set(pid, record);
    return record;
  }

  of(pid: number): NetworkEgress | undefined {
    return this.#records.get(pid);
  }

  /**
   * An exec keeps the process's own record. A first launch takes the nearest launched ancestor's:
   * processes that never ran a Worker (host commands, command roots) cannot change it. When an
   * ancestor was reaped before this launch, the process root's record stands in.
   */
  private inherited(pid: number): NetworkEgress | undefined {
    if (this.#records.has(pid)) return this.#records.get(pid);
    const own = this.table.get(pid);
    let current = own;
    while (current && current.parentPid !== 0) {
      const parentPid = current.parentPid;
      if (this.#records.has(parentPid)) return this.#records.get(parentPid);
      current = this.table.get(parentPid);
    }
    if (current || own?.rootPid === undefined) return undefined;
    return this.#records.get(own.rootPid);
  }
}
