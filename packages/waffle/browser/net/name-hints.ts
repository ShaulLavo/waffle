// The kernel's address → name hints, one set per egress record (ADR 008 "Hint set"). The DNS
// forwarder writes them from live answers; a TCP connect and an external datagram read them and
// hand the names to the record's `connect` or `datagram` with the numeric target. Hints are
// candidates only: the relay resolves each name again and admits the address only if it is still
// in the answer. docs/host-abi.md "Outbound egress" is the contract.
import type { NetworkEgress } from "./outbound.js";

/** Names one address keeps, the most recent first. The relay accepts at most this many. */
export const HINT_NAMES_PER_ADDRESS = 2;
/** Addresses one egress record keeps; the least recently used goes first. */
export const HINT_ADDRESSES = 4096;
const MS_PER_SECOND = 1000;
const MAPPED_V4_PREFIX = "::ffff:";

/** One A or AAAA answer for a name: the address and its TTL along the whole CNAME path. */
export interface AddressAnswer {
  readonly address: string;
  readonly ttlSeconds: number;
}

/**
 * The key for `address`. A v4-mapped IPv6 address names the IPv4 address it maps, as the relay's
 * canonical form does, so a dual-stack socket's mapped connect finds the A answer's hint.
 */
function hintKey(address: string): string {
  const lower = address.toLowerCase();
  const mapped = lower.startsWith(MAPPED_V4_PREFIX) ? lower.slice(MAPPED_V4_PREFIX.length) : "";
  return mapped.includes(".") ? mapped : lower;
}

/** Drops `names`' expired entries. */
function prune(names: Map<string, number>, now: number): void {
  for (const [name, expires] of names) if (expires <= now) names.delete(name);
}

/**
 * One record's hints. Each address maps its names to their expiry. Map order is recency: a name
 * moves to the end when an answer names it, and an address when it is written or read.
 */
class HintSet {
  readonly #addresses = new Map<string, Map<string, number>>();

  learn(name: string, address: string, expires: number, now: number): void {
    const key = hintKey(address);
    const names = this.#addresses.get(key) ?? new Map<string, number>();
    this.#addresses.delete(key);
    this.#addresses.set(key, names);
    names.delete(name);
    names.set(name, expires);
    prune(names, now);
    for (const oldest of names.keys()) {
      if (names.size <= HINT_NAMES_PER_ADDRESS) break;
      names.delete(oldest);
    }
    for (const oldest of this.#addresses.keys()) {
      if (this.#addresses.size <= HINT_ADDRESSES) break;
      this.#addresses.delete(oldest);
    }
  }

  /** Drops `name` from `address` without touching recency; a set left empty goes. */
  forget(name: string, address: string): void {
    const key = hintKey(address);
    const names = this.#addresses.get(key);
    if (!names?.delete(name) || names.size > 0) return;
    this.#addresses.delete(key);
  }

  names(address: string, now: number): readonly string[] | undefined {
    const key = hintKey(address);
    const names = this.#addresses.get(key);
    if (!names) return undefined;
    this.#addresses.delete(key);
    prune(names, now);
    if (names.size === 0) return undefined;
    this.#addresses.set(key, names);
    return Object.freeze(Array.from(names.keys()).reverse());
  }

  get size(): number {
    return this.#addresses.size;
  }
}

/**
 * The hint sets of every egress record in one runtime, held only as long as the record is.
 * `now` is a monotonic millisecond clock.
 */
export class NameHints {
  readonly #records = new WeakMap<NetworkEgress, HintSet>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /**
   * `egress` received `answers` for `name`. Each name expires `ttlSeconds` after now; a later
   * answer sets its expiry again from that answer's TTL, and reading a hint never renews it. A
   * TTL of zero expires the name at once: it removes an existing hint and adds nothing.
   */
  learn(egress: NetworkEgress, name: string, answers: readonly AddressAnswer[]): void {
    const now = this.now();
    const known = this.#records.get(egress);
    for (const answer of answers) if (answer.ttlSeconds <= 0) known?.forget(name, answer.address);
    const live = answers.filter((answer) => answer.ttlSeconds > 0);
    if (live.length === 0) return;
    const set = known ?? new HintSet();
    this.#records.set(egress, set);
    for (const answer of live)
      set.learn(name, answer.address, now + answer.ttlSeconds * MS_PER_SECOND, now);
  }

  /** The live names `egress` has for `address`, the most recent first, or undefined. */
  names(egress: NetworkEgress | undefined, address: string): readonly string[] | undefined {
    if (!egress) return undefined;
    return this.#records.get(egress)?.names(address, this.now());
  }

  /** Addresses `egress` holds hints for, expired or not, for bound checks. */
  addressCount(egress: NetworkEgress): number {
    return this.#records.get(egress)?.size ?? 0;
  }
}
