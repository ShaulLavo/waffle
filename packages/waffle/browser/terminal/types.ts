import type { Readiness, Stream } from "../../core/descriptors.js";

export const identityBrand = Symbol();
export const contextBrand = Symbol();
export const groupBrand = Symbol();
export const memberBrand = Symbol();
export const planBrand = Symbol();
export const leaseBrand = Symbol();
const stampBrand = Symbol();
export const turnBrand = Symbol();

export interface TerminalIdentity {
  readonly [identityBrand]: true;
}

export interface TerminalContext {
  readonly [contextBrand]: true;
}

export interface TerminalGroup {
  readonly [groupBrand]: true;
}
export interface TerminalMember {
  readonly [memberBrand]: true;
}
export interface TerminalMemberPlan {
  readonly [planBrand]: true;
}

export interface TerminalLease {
  readonly [leaseBrand]: true;
}

export type TerminalSelection = number & { readonly [stampBrand]: true };
export type TerminalMode = "raw" | "cooked";
export type TerminalTarget = 0 | 1 | 2;
export type TerminalReason = "completed" | "start-failed" | "cancelled" | "disposed" | "failed";
export type TerminalFailure =
  | "AGAIN"
  | "CLOSED"
  | "STALE"
  | "DENIED"
  | "CAPACITY"
  | "INVALID"
  | "PROCESS_GONE"
  | "CANCELED"
  | "EXHAUSTED";
export type TerminalResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "error"; readonly code: TerminalFailure };

export interface TerminalGeometry {
  readonly columns: number;
  readonly rows: number;
}
export interface TerminalGeometrySnapshot extends TerminalGeometry {
  readonly revision: number;
}
export interface TerminalSnapshot {
  readonly mode: TerminalMode;
  readonly modeRevision: number;
  readonly geometry: TerminalGeometrySnapshot;
  readonly selection: TerminalSelection | null;
}

export interface TerminalTurn extends TerminalSnapshot {
  readonly [turnBrand]: true;
}
export type TerminalChange =
  | { readonly kind: "mode"; readonly previous: TerminalMode; readonly next: TerminalMode }
  | {
      readonly kind: "selection";
      readonly previous: TerminalSelection | null;
      readonly next: TerminalSelection | null;
    }
  | {
      readonly kind: "membership";
      readonly previous: TerminalSelection;
      readonly next: TerminalSelection;
    };

export interface TerminalPolicy {
  tryRead(turn: TerminalTurn, chunks: readonly Uint8Array[]): number;
  inputReadiness(turn: TerminalTurn): Pick<Readiness, "readable" | "nbytes">;

  transition(turn: TerminalTurn, change: TerminalChange): TerminalResult<void>;
  tryWrite(target: 1 | 2, chunks: readonly Uint8Array[]): number;
  outputReadiness(target: 1 | 2): Pick<Readiness, "writable">;
}

export interface TerminalDisplay {
  readonly identity: TerminalIdentity;
  inherit(): TerminalContext;
  snapshot(): TerminalResult<TerminalSnapshot>;
  input(accept: (turn: TerminalTurn) => number): TerminalResult<number>;

  resize(geometry: TerminalGeometry): TerminalResult<TerminalGeometrySnapshot>;

  outputDrained(): void;

  close(reason: TerminalReason): void;
}

export interface TerminalPlannedMember {
  readonly member: TerminalMemberPlan;

  readonly context: TerminalContext;
}
export interface TerminalAdmittedMember {
  readonly member: TerminalMember;

  readonly context: TerminalContext;

  readonly lease: TerminalLease | null;
}
export interface TerminalMemberUpdate {
  readonly lease: TerminalLease | null;
}

export type TerminalGroupStatus = "active" | "retired" | "stale" | "unknown";
export type TerminalMemberStatus = "bound" | "pending" | "removed" | "stale" | "unknown";
export type TerminalControlState =
  | { readonly kind: "closed"; readonly code: TerminalFailure }
  | {
      readonly kind: "open";
      readonly snapshot: TerminalSnapshot;
      readonly selection: {
        readonly group: TerminalGroup;
        readonly lease: TerminalLease;
        readonly rootMember: TerminalMember | null;
      } | null;
    };
export interface TerminalControlReceipt {
  readonly phase: "not-entered" | "rolled-back" | "committed";
  /** Authoritative bounded snapshot at completion; null if no turn was acquired. */
  readonly state: TerminalControlState | null;
  group(handle: TerminalGroup): TerminalGroupStatus;
  member(handle: TerminalMember | TerminalMemberPlan): TerminalMemberStatus;
  lease(handle: TerminalLease): boolean | "unknown";
}
export type TerminalControlResult<T> = TerminalResult<T> & {
  readonly receipt: TerminalControlReceipt;
};
export interface TerminalControlTurn {
  /** Publish local bookkeeping only after commit. No terminal calls; use receipt-issued state. */
  publish(operation: (receipt: TerminalControlReceipt) => undefined): void;
}
export interface TerminalControlOptions {
  readonly signal?: AbortSignal;
  /** Once before promise settlement, including rollback, cancellation or a thrown callback. */
  readonly settled?: (receipt: TerminalControlReceipt) => undefined;
}
export interface TerminalAuthority {
  /** Wait for the page control lane, then execute synchronous work exactly once. */
  control<T>(
    work: (turn: TerminalControlTurn) => TerminalResult<T>,
    options?: TerminalControlOptions,
  ): Promise<TerminalControlResult<T>>;
  /** Queued like `control`: atomically discard all unread input of this policy's channel.
   * Bytes are consumed only in a committed receipt; terminal metadata never changes. */
  flushInput(options?: TerminalControlOptions): Promise<TerminalControlResult<void>>;
  createGroup(options: { readonly initialMode: TerminalMode }): TerminalResult<TerminalGroup>;
  planMember(options: {
    readonly group: TerminalGroup;
    readonly parent: TerminalMember;
  }): TerminalResult<TerminalPlannedMember>;

  bindMember(options: {
    readonly planned: TerminalMemberPlan;
    readonly pid: number;
  }): TerminalResult<TerminalAdmittedMember>;

  admitExisting(options: {
    readonly group: TerminalGroup;
    readonly pid: number;
  }): TerminalResult<TerminalAdmittedMember>;

  cancelPlan(planned: TerminalMemberPlan): TerminalResult<void>;

  removeMember(member: TerminalMember): TerminalResult<TerminalMemberUpdate>;

  acquire(options: {
    readonly group: TerminalGroup;
    readonly expected: null;
  }): TerminalResult<TerminalLease>;

  transfer(options: {
    readonly from: TerminalLease;
    readonly to: TerminalGroup;
  }): TerminalResult<TerminalLease>;

  startBackground(group: TerminalGroup): TerminalResult<void>;

  release(options: {
    readonly lease: TerminalLease;
    readonly restore: TerminalGroup | null;
  }): TerminalResult<TerminalLease | null>;

  retireGroup(options: {
    readonly group: TerminalGroup;
    readonly reason: TerminalReason;
  }): TerminalResult<void>;
}

export interface TerminalGeometrySubscription {
  poll(): TerminalResult<TerminalGeometrySnapshot | null>;

  wait(): Promise<TerminalResult<TerminalGeometrySnapshot>>;
  dispose(): void;
}
export interface TerminalControls {
  snapshot(): TerminalResult<TerminalSnapshot>;

  setMode(options: {
    readonly expected: TerminalSelection | null;
    readonly mode: TerminalMode;
  }): TerminalResult<void>;
  subscribeGeometry(): TerminalResult<TerminalGeometrySubscription>;
}

export interface TerminalAttachment {
  readonly identity: TerminalIdentity;
  resolve(target: TerminalTarget): Stream;

  inherit(): TerminalContext;

  ready(): TerminalResult<void>;
  dispose(): void;
}
