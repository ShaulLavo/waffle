import type { ProcessExit } from "../proc/types.js";
import type { WasmPages } from "./platform.js";

/** Where a charge stands: `AwaitingCollection` and `Debt` are the two states of a stopped holder. */
export const ChargeState = {
  Live: "live",
  Draining: "draining",
  Idle: "idle",
  AwaitingCollection: "awaiting-collection",
  Debt: "debt",
} as const;
export type ChargeState = (typeof ChargeState)[keyof typeof ChargeState];
/** A backing's phase is its holder's charge state; a backing is never idle. */
export type BackingPhase = Exclude<ChargeState, typeof ChargeState.Idle>;
/** `retire()` result: still `pending`, or the charge state the stopped backing settled in. */
export type BackingRetirement =
  | "pending"
  | typeof ChargeState.AwaitingCollection
  | typeof ChargeState.Debt;

export interface SharedGuestMemoryPlan {
  readonly initialPages: WasmPages;
  readonly actualMaximumPages: WasmPages;
  readonly sourceMaximumPages: WasmPages;
}

export type SharedGuestMemoryShape = SharedGuestMemoryPlan & { readonly kind: "shared-guest" };
export type BackingOwner = Readonly<{ directory: string; pid: number; generation: number }>;
export type SharedGuestThreadKey = BackingOwner & Readonly<{ tid: number }>;
export type SharedGuestCallKey = Readonly<{ thread: SharedGuestThreadKey; sequence: number }>;
export type SharedGuestAliasRole =
  | Readonly<{ kind: "service"; incarnation: number }>
  | Readonly<{ kind: "guest"; thread: SharedGuestThreadKey }>
  /** A process image (main or thread) with its own filesystem connection and controls. */
  | Readonly<{ kind: "image"; thread: SharedGuestThreadKey }>;

export interface SharedGuestSnapshot extends SharedGuestMemoryPlan {
  readonly id: symbol;
  readonly owner: BackingOwner;
  readonly phase: BackingPhase;
  readonly aliases: Readonly<{ reserved: number; transferred: number; retained: number }>;
  readonly continuations: Readonly<{ active: number; retained: number }>;
  readonly fence: "pending" | "passed" | "failed";
  readonly chargedBytes: number;
}

/** Trusted page hooks, bound to the actual Worker before invoking stop. */
export interface SharedGuestStop {
  idle(): void | Promise<void>;
  terminate(): unknown;
  cleanup(): void | Promise<void>;
}

export interface SharedGuestStopReceipt {
  readonly alias: symbol;
}

export type SharedGuestFence =
  | Readonly<{ kind: "no-agent" }>
  /**
   * Every alias is an image. Passes once `revoked`, the joined settlement of every image's
   * attachment revocations, has settled, and every alias is stopped or aborted: none is left
   * transferred or retained. The backing never reaches into the attachments itself.
   *
   * Order: before this fence, settle every image. Call `stop()` on a launched image. Call its
   * admission ticket's `abort()` for an image admitted but never launched, and the alias's
   * `abortBeforeTransfer()` for one never admitted (that call throws once a ticket holds the
   * alias). The fence joins the stops but never starts one. Called while any alias has not begun
   * stopping, it throws `SharedGuestFenceOrderError` and leaves the backing as it was, so the
   * caller can stop the rest and fence again.
   */
  | Readonly<{ kind: "images"; revoked: Promise<unknown> }>
  | Readonly<{
      kind: "service";
      alias: SharedGuestAlias;
      drain(): void | Promise<void>;
      filesystem(): void | Promise<void>;
      dispose(): void | Promise<void>;
    }>;

/** The images fence was called before every alias began stopping; nothing changed. */
export class SharedGuestFenceOrderError extends Error {
  override readonly name = "SharedGuestFenceOrderError";
}

export interface SharedGuestSafetyReceipt {
  readonly backing: symbol;
  readonly kind: "fenced" | "no-agent";
}

export interface SharedGuestSource {
  create(input: SharedGuestMemoryPlan & Readonly<{ owner: BackingOwner }>): SharedGuestBacking;
}

export interface SharedGuestBacking {
  readonly id: symbol;
  readonly owner: BackingOwner;
  alias(role: SharedGuestAliasRole): SharedGuestAlias;
  continuation(call: SharedGuestCallKey): BackingContinuation;
  seal(winner: ProcessExit): void;
  fence(input: SharedGuestFence): Promise<SharedGuestSafetyReceipt>;
  fail(cause: unknown): void;
  retire(): Readonly<{ kind: BackingRetirement }>;
}

export interface SharedGuestAlias {
  readonly id: symbol;
  transfer(): Readonly<{ memory: WebAssembly.Memory; alias: symbol }>;
  abortBeforeTransfer(): void;
  stop(lifecycle: SharedGuestStop): Promise<SharedGuestStopReceipt>;
  failed(cause: unknown): void;
}

export interface BackingContinuation {
  readonly id: symbol;
  /** Retain captured wait SABs and queued control deliveries under this admitted call. */
  retain(buffer: SharedArrayBuffer): () => void;
  settle(close: () => void | Promise<void>): Promise<void>;
  failed(cause: unknown): void;
}

export function backingOwner(owner: BackingOwner): BackingOwner {
  if (
    typeof owner.directory !== "string" ||
    !owner.directory ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    !Number.isSafeInteger(owner.generation) ||
    owner.generation < 1
  )
    throw new TypeError("Invalid shared guest owner");
  return Object.freeze({
    directory: owner.directory,
    pid: owner.pid,
    generation: owner.generation,
  });
}

export function sameBackingOwner(a: BackingOwner, b: BackingOwner): boolean {
  return a.directory === b.directory && a.pid === b.pid && a.generation === b.generation;
}
