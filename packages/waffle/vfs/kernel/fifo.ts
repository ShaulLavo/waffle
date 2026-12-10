// POSIX FIFOs in the fs kernel. Every FIFO end is a pipe end the kernel holds: the page makes one
// pipe per FIFO while it has ends, and every end of every process reserves on that pipe under the
// kernel FIFO holder pid. The pipe's references are the only reader and writer counts, as Linux's
// `pipe->readers`/`writers`; the node keeps Linux's arrival counters (`r_counter`/`w_counter`).
import type { PipeRing } from "../../core/filesystem.js";
import { OpenAccess } from "../../core/open-access.js";
import { PipeDirection } from "../../core/slot-kind.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsOpenFile } from "../ofd.js";
import { allocatePipeId } from "./endpoint-resource.js";

/** The access a FIFO end was opened with. */
export type FifoAccess =
  | typeof OpenAccess.READ
  | typeof OpenAccess.WRITE
  | typeof OpenAccess.READWRITE;

/** One reserved FIFO end on its pipe: the ring it binds and the direction it moves bytes in. */
export interface FifoReservation {
  readonly ring: PipeRing;
  readonly direction: PipeDirection;
}

/** A FIFO's pipe, as its node reserves ends on it; every reservation is the kernel FIFO holder's. */
export interface FifoPipe {
  /** Every reference closed: the pipe retired, and the next open needs a fresh one. */
  readonly closed: boolean;
  /** Whether the pipe has a reserved or live end in `direction`. */
  present(direction: PipeDirection): boolean;
  /**
   * One more reference in `direction`, waiting out a temporary refusal under `signal`;
   * `undefined` once the pipe closed.
   */
  reserve(direction: PipeDirection, signal: AbortSignal): Promise<FifoReservation | undefined>;
  /** Drop a reservation no end was committed with. */
  release(reservation: FifoReservation): void;
}

/** Where FIFO pipes come from: the page makes them, and the kernel's relay maps each for its node. */
export interface FifoPipes {
  /**
   * A new pipe for an opener in fs context `opener`, mapped for `user` alone until `ended(user)`;
   * `undefined` when no page serves pipes or the opener's root is not adopted.
   */
  create(opener: number, user: bigint): Promise<FifoPipe | undefined>;
  /**
   * Release `reservation` on the pipe `user` maps once `unpinned` settles. Rejects when the pipe is
   * no longer mapped, so the reference leaked.
   */
  releaseHeld(user: bigint, reservation: FifoReservation, unpinned: Promise<void>): Promise<void>;
  /** The node no longer maps the pipe: the page may dispose it. */
  ended(user: bigint): void;
  /** A reference that could not be released. */
  fault(error: unknown): void;
}

/** What a FIFO open asks for. */
export interface FifoOpenRequest {
  readonly access: FifoAccess;
  readonly nonBlock: boolean;
  /** The opener's fs context: a new pipe is charged to its root. */
  readonly opener: number;
  /** Cancels a parked open (a signal, or the lane going away). */
  readonly signal: AbortSignal;
}

/** One FIFO pipe while the node maps it. */
interface FifoBacking {
  readonly pipe: FifoPipe;
  /** The node's user of the kernel's mapping of `pipe`, from the description id space. */
  readonly user: bigint;
  /** The kernel's pipe number for the ends' endpoint ids. */
  readonly kernelPipeId: number;
  ended: boolean;
  /** A release failed and was reported: the pipe leaked once, however many ends close after. */
  faulted: boolean;
}

/** The reservations one FIFO description holds, one per direction it can move bytes in. */
interface FifoReservations {
  readonly read?: FifoReservation;
  readonly write?: FifoReservation;
}

const NO_RESERVATIONS: FifoReservations = {};

function directionsOf(access: FifoAccess): readonly PipeDirection[] {
  if (access === OpenAccess.READ) return [PipeDirection.READ];
  if (access === OpenAccess.WRITE) return [PipeDirection.WRITE];
  return [PipeDirection.READ, PipeDirection.WRITE];
}

function withReservation(
  reservations: FifoReservations,
  reservation: FifoReservation,
): FifoReservations {
  return reservation.direction === PipeDirection.READ
    ? { ...reservations, read: reservation }
    : { ...reservations, write: reservation };
}

function reservationList(reservations: FifoReservations): FifoReservation[] {
  const list: FifoReservation[] = [];
  if (reservations.read) list.push(reservations.read);
  if (reservations.write) list.push(reservations.write);
  return list;
}

/** Drop reservations no end was committed with. */
function dropReservations(pipe: FifoPipe, reservations: FifoReservations): undefined {
  for (const taken of reservationList(reservations)) pipe.release(taken);
  return undefined;
}

/** `promise`, or EINTR once `signal` aborts first. */
function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(interrupted());
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(interrupted());
    signal.addEventListener("abort", cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

function interrupted(): VfsErrnoError {
  return new VfsErrnoError(Errno.EINTR, "FIFO open interrupted while waiting for a partner");
}

/**
 * One open FIFO description: its reservations on the FIFO's pipe, released together once, when
 * the description's last reference goes and nothing pins it.
 */
export class FifoEnd {
  #released = false;

  constructor(
    readonly node: FifoNode,
    readonly access: FifoAccess,
    private readonly backing: FifoBacking,
    private readonly reservations: FifoReservations,
    /**
     * `writerArrivals` when a nonblocking reader opened with no writer: until a writer arrives, its
     * poll shows no hangup, as Linux's `pipe_poll` compares `w_counter`.
     */
    private readonly hupBaseline: number | undefined,
  ) {}

  /** The direction its endpoint id names: read for any end that can read. */
  get direction(): PipeDirection {
    return this.access === OpenAccess.WRITE ? PipeDirection.WRITE : PipeDirection.READ;
  }

  get kernelPipeId(): number {
    return this.backing.kernelPipeId;
  }

  /** The node's user of the pipe's mapping, which every relayed operation on this end names. */
  get mappingUser(): bigint {
    return this.backing.user;
  }

  /** The ring a transfer in `direction` goes to, or `undefined` when this end cannot move that way. */
  ring(direction: PipeDirection): PipeRing | undefined {
    const reservation =
      direction === PipeDirection.READ ? this.reservations.read : this.reservations.write;
    return reservation?.ring;
  }

  /** Whether a poll should hide a hangup: no writer arrived since this reader's nonblocking open. */
  hidesHangup(): boolean {
    return this.hupBaseline !== undefined && this.node.writerArrivals === this.hupBaseline;
  }

  /** The description's last reference is gone: release its reservations once `unpinned` settles. */
  release(unpinned: Promise<void>): void {
    if (this.#released) return;
    this.#released = true;
    this.node.release(this.backing, this.reservations, unpinned);
  }
}

/**
 * A FIFO inode while anything opens or holds it: its arrival counters, the openers parked on it,
 * and the pipe it maps. It retains the inode, so the inode's number is never reused under it and an
 * unlink, rename or new node at the path cannot redirect an opener.
 */
export class FifoNode {
  /** Linux's `r_counter` and `w_counter`: they move on every open of that direction. */
  readerArrivals = 0;
  writerArrivals = 0;
  private readonly waiters = new Set<() => void>();
  private backing: FifoBacking | undefined;
  /** A `CREATE` in flight. It belongs to the node, not to the opener that started it. */
  private creating: Promise<FifoBacking | undefined> | undefined;
  /** Opens registering or parked now. */
  private opening = 0;
  /** Reservation sets taken and not yet released: parked or committed ends. */
  private registered = 0;

  constructor(
    private readonly table: FifoTable,
    readonly key: string,
    /** The retained inode, which also serves `fstat` on the node's ends. */
    readonly inode: VfsOpenFile,
  ) {}

  /** Open an end: register, park until a partner arrives when the rules say so, and commit. */
  async open(request: FifoOpenRequest): Promise<FifoEnd> {
    this.opening++;
    try {
      return await this.openRegistered(request);
    } finally {
      this.opening--;
      this.settle();
    }
  }

  private async openRegistered(request: FifoOpenRequest): Promise<FifoEnd> {
    // A nonblocking writer with no reader fails before any CREATE, reservation or counter change.
    if (this.lacksReader(request)) throw noReader();
    const { backing, reservations } = await this.register(request);
    try {
      // The last reader may have left while this writer reserved: it still fails, and never parks.
      // `awaitPartner` checks again against the backing, for a backing that changed meanwhile.
      if (this.lacksReader(request)) throw noReader();
      this.arrived(request.access);
      const hupBaseline = await this.awaitPartner(backing, request);
      return new FifoEnd(this, request.access, backing, reservations, hupBaseline);
    } catch (error) {
      this.release(backing, reservations, Promise.resolve());
      throw error;
    }
  }

  /** A nonblocking writer that finds no reader, which Linux refuses with `ENXIO` and never parks. */
  private lacksReader(request: FifoOpenRequest): boolean {
    return (
      request.access === OpenAccess.WRITE && request.nonBlock && !this.present(PipeDirection.READ)
    );
  }

  /** Whether the pipe has a reserved or live end in `direction`. */
  present(direction: PipeDirection): boolean {
    const backing = this.backing;
    return backing !== undefined && !backing.ended && backing.pipe.present(direction);
  }

  /** Reserve every direction `request` needs on the current pipe, making one when there is none. */
  private async register(
    request: FifoOpenRequest,
  ): Promise<{ readonly backing: FifoBacking; readonly reservations: FifoReservations }> {
    for (;;) {
      const backing = await this.backingFor(request);
      if (!backing) throw new VfsErrnoError(Errno.ENOTSUP, "No page makes pipes for this FIFO");
      const reservations = await this.reserve(backing, request);
      if (reservations) {
        this.registered++;
        return { backing, reservations };
      }
      // The pipe retired under the reservation: end its mapping and make a fresh one.
      this.endMapping(backing);
    }
  }

  /** The reservations, or `undefined` when the pipe closed first. */
  private async reserve(
    backing: FifoBacking,
    request: FifoOpenRequest,
  ): Promise<FifoReservations | undefined> {
    let reservations = NO_RESERVATIONS;
    try {
      for (const direction of directionsOf(request.access)) {
        const reservation = await backing.pipe.reserve(direction, request.signal);
        if (!reservation) return dropReservations(backing.pipe, reservations);
        reservations = withReservation(reservations, reservation);
      }
      return reservations;
    } catch (error) {
      dropReservations(backing.pipe, reservations);
      throw request.signal.aborted ? interrupted() : error;
    }
  }

  /** The pipe the node maps, made now when it maps none. */
  private async backingFor(request: FifoOpenRequest): Promise<FifoBacking | undefined> {
    for (;;) {
      const backing = this.backing;
      if (backing && !backing.pipe.closed) return backing;
      // A pipe that retired after its last end closed holds nothing: POSIX discards its data.
      if (backing) this.endMapping(backing);
      this.creating ??= this.create(request.opener);
      if (!(await cancellable(this.creating, request.signal))) return undefined;
    }
  }

  private async create(opener: number): Promise<FifoBacking | undefined> {
    try {
      const pipes = this.table.pipes();
      if (!pipes) return undefined;
      const kernelPipeId = allocatePipeId();
      const user = this.table.allocateUser();
      const pipe = await pipes.create(opener, user);
      if (!pipe) return undefined;
      const backing = { pipe, user, kernelPipeId, ended: false, faulted: false };
      this.backing = backing;
      return backing;
    } finally {
      this.creating = undefined;
      // Every opener that started it may have been cancelled meanwhile.
      this.settle();
    }
  }

  private arrived(access: FifoAccess): void {
    if (access !== OpenAccess.WRITE) this.readerArrivals++;
    if (access !== OpenAccess.READ) this.writerArrivals++;
    this.wake();
  }

  /**
   * Wait for a partner when the rules say so, and return a nonblocking lone reader's hangup
   * baseline. A partner is a reserved or live end of the other direction; a reader or writer that
   * parks waits for the other side's arrival counter to move, so a partner that opens and closes
   * again still releases it.
   */
  private async awaitPartner(
    backing: FifoBacking,
    request: FifoOpenRequest,
  ): Promise<number | undefined> {
    if (request.access === OpenAccess.READWRITE) return undefined;
    const partner = request.access === OpenAccess.READ ? PipeDirection.WRITE : PipeDirection.READ;
    if (this.present(partner) && this.backing === backing) return undefined;
    if (request.access === OpenAccess.READ && request.nonBlock) return this.writerArrivals;
    // Also covers a backing replaced between `register` and this commit, which the recheck in
    // `openRegistered` does not see. Keep both checks.
    if (request.nonBlock) throw noReader();
    const counter = () =>
      request.access === OpenAccess.READ ? this.writerArrivals : this.readerArrivals;
    const seen = counter();
    await this.until(() => counter() !== seen, request.signal);
    return undefined;
  }

  /** Resolve once `ready` holds; a cancel before then rejects with EINTR. */
  private until(ready: () => boolean, signal: AbortSignal): Promise<void> {
    if (ready()) return Promise.resolve();
    if (signal.aborted) return Promise.reject(interrupted());
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!ready()) return;
        finish();
        resolve();
      };
      const cancel = () => {
        finish();
        // An arrival that already happened commits the open, even with a signal pending.
        if (ready()) resolve();
        else reject(interrupted());
      };
      const finish = () => {
        this.waiters.delete(check);
        signal.removeEventListener("abort", cancel);
      };
      this.waiters.add(check);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  private wake(): void {
    for (const waiter of Array.from(this.waiters)) waiter();
  }

  /**
   * The one release of a description's or a cancelled opener's reservations. It ends the node's
   * mapping once the pipe retired, or when a release failed and the reference leaked.
   */
  release(backing: FifoBacking, reservations: FifoReservations, unpinned: Promise<void>): void {
    const pipes = this.table.pipes();
    const list = reservationList(reservations);
    if (!pipes) {
      // Nothing serves pipes any more, so nothing is left to release.
      this.registered--;
      this.settle();
      return;
    }
    void Promise.allSettled(
      Array.from(list, (reservation) => pipes.releaseHeld(backing.user, reservation, unpinned)),
    ).then((results) => {
      this.registered--;
      const failed = results.find((result) => result.status === "rejected");
      if (failed && !backing.faulted) {
        backing.faulted = true;
        pipes.fault(failed.reason);
      }
      if (failed || backing.pipe.closed) this.endMapping(backing);
      this.wake();
      this.settle();
    });
  }

  /** Stop mapping `backing`, once: the next open makes a fresh pipe. */
  private endMapping(backing: FifoBacking): void {
    if (backing.ended) return;
    backing.ended = true;
    if (this.backing === backing) this.backing = undefined;
    this.table.pipes()?.ended(backing.user);
  }

  /**
   * With no open in flight: end a mapping no end holds (a fresh pipe whose openers were all
   * cancelled, which never retires since no end was admitted to it), then leave the table once
   * nothing maps the node.
   */
  private settle(): void {
    if (this.opening > 0 || this.creating) return;
    if (this.backing && this.registered === 0) this.endMapping(this.backing);
    if (this.backing) return;
    this.table.forget(this);
  }
}

/**
 * The FIFO nodes the kernel has open, by inode. A node retains its inode, so `(mount, inode)`
 * names one FIFO for as long as the node lives.
 */
export class FifoTable {
  private readonly nodes = new Map<string, FifoNode>();

  constructor(
    /** Where pipes come from, once a page serves them. */
    readonly pipes: () => FifoPipes | undefined,
    /** A mapping user id from the description id space. */
    readonly allocateUser: () => bigint,
  ) {}

  /** Nodes open now. */
  get size(): number {
    return this.nodes.size;
  }

  /**
   * Open an end of the FIFO `file` names. The table keeps `file` as the node's inode when it makes
   * the node, and closes it otherwise.
   */
  open(file: VfsOpenFile, request: FifoOpenRequest): Promise<FifoEnd> {
    const key = `${file.mountId}:${file.inode}`;
    const known = this.nodes.get(key);
    if (!known) {
      const node = new FifoNode(this, key, file);
      this.nodes.set(key, node);
      return node.open(request);
    }
    // Join before the duplicate's close, which waits: a last end's release that finishes meanwhile
    // would forget the node, and this opener would meet no partner on it.
    const opened = known.open(request);
    void closeInode(file);
    return opened;
  }

  forget(node: FifoNode): void {
    if (this.nodes.get(node.key) !== node) return;
    this.nodes.delete(node.key);
    void closeInode(node.inode);
  }
}

function noReader(): VfsErrnoError {
  return new VfsErrnoError(Errno.ENXIO, "No process has the FIFO open for reading");
}

/** A FIFO's inode holds no record locks of its own, so closing it releases nobody's locks. */
function closeInode(file: VfsOpenFile): Promise<void> {
  return file.close({ skipPosixRelease: true }).catch(() => {});
}
