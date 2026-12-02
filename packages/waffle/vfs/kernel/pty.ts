import type { DevfsHooks, DevfsPtsDescriptor, DevfsPtyHandle } from "../devfs.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { CallerContext } from "../types.js";
import { PollEvent, ReadinessNotifier } from "./readiness.js";

const DEFAULT_PTY_RING_CAPACITY = 65_536;
const MAX_CANON_LINE_BYTES = 4096;

/** POSIX termios local flags (c_lflag). */
export const TermiosLFlag = {
  ISIG: 0x0001,
  ICANON: 0x0002,
  ECHO: 0x0008,
  ECHOE: 0x0010,
  ECHOK: 0x0020,
  ECHONL: 0x0040,
} as const;

/** POSIX termios output flags (c_oflag). */
export const TermiosOFlag = {
  OPOST: 0x0001,
  ONLCR: 0x0004,
} as const;

/** POSIX termios input flags (c_iflag). */
export const TermiosIFlag = {
  ICRNL: 0x0100,
} as const;

export interface TermiosState {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  vintr: number; // ^C (3)
  vquit: number; // ^\ (28)
  verase: number; // DEL (127)
  veof: number; // ^D (4)
  vsusp: number; // ^Z (26)
}

export interface PtyWinsize {
  readonly rows: number;
  readonly cols: number;
}

export function defaultTermios(): TermiosState {
  return {
    iflag: TermiosIFlag.ICRNL,
    oflag: TermiosOFlag.OPOST | TermiosOFlag.ONLCR,
    cflag: 0o00060, // CS8
    lflag: TermiosLFlag.ISIG | TermiosLFlag.ICANON | TermiosLFlag.ECHO | TermiosLFlag.ECHOE,
    vintr: 0x03, // ^C
    vquit: 0x1c, // ^\
    verase: 0x7f, // DEL
    veof: 0x04, // ^D
    vsusp: 0x1a, // ^Z
  };
}

class ByteQueue {
  private readonly buf: Uint8Array;
  private head = 0;
  private len = 0;

  constructor(readonly capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  get size(): number {
    return this.len;
  }

  get space(): number {
    return this.capacity - this.len;
  }

  pushBytes(src: Uint8Array): number {
    const take = Math.min(src.byteLength, this.space);
    for (let i = 0; i < take; i++) {
      this.buf[(this.head + this.len) % this.capacity] = src[i]!;
      this.len++;
    }
    return take;
  }

  pushByte(byte: number): boolean {
    if (this.len >= this.capacity) return false;
    this.buf[(this.head + this.len) % this.capacity] = byte & 0xff;
    this.len++;
    return true;
  }

  popInto(dst: Uint8Array): number {
    const take = Math.min(dst.byteLength, this.len);
    for (let i = 0; i < take; i++) {
      dst[i] = this.buf[this.head]!;
      this.head = (this.head + 1) % this.capacity;
      this.len--;
    }
    return take;
  }

  clear(): void {
    this.head = 0;
    this.len = 0;
  }
}

export interface KernelPtySignalCallback {
  (pgid: number, signal: number): void;
}

const SIGINT = 2;
const SIGQUIT = 3;
const SIGTSTP = 20;
const SIGWINCH = 28;

/**
 * Shared state for one kernel PTY pair (master <-> slave) with POSIX line discipline,
 * termios, winsize, foreground process group, and lost-wake-safe readiness (Spec §14 K8).
 */
export class KernelPtyPair {
  readonly id: number;
  readonly generation: bigint;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;

  readonly masterToSlave = new ByteQueue(DEFAULT_PTY_RING_CAPACITY);
  readonly slaveToMaster = new ByteQueue(DEFAULT_PTY_RING_CAPACITY);
  readonly readiness = new ReadinessNotifier();

  termios: TermiosState = defaultTermios();
  winsize: PtyWinsize = { rows: 24, cols: 80 };
  foregroundPgid: number;
  sessionId: number;
  masterOpen = true;
  slaveRefs = 0;
  hadSlave = false;

  private readonly canonLine: number[] = [];
  private eofQueued = false;
  private readonly onSignal: KernelPtySignalCallback | undefined;
  private readonly onDestroy: (id: number) => void;

  constructor(
    id: number,
    generation: bigint,
    owner: CallerContext,
    onSignal: KernelPtySignalCallback | undefined,
    onDestroy: (id: number) => void,
  ) {
    this.id = id;
    this.generation = generation;
    this.uid = owner.uid;
    this.gid = owner.gid;
    this.mode = 0o620;
    this.foregroundPgid = owner.pid;
    this.sessionId = owner.pid;
    this.onSignal = onSignal;
    this.onDestroy = onDestroy;
  }

  getTermios(): TermiosState {
    return { ...this.termios };
  }

  setTermios(next: Partial<TermiosState>): void {
    const wasCanon = (this.termios.lflag & TermiosLFlag.ICANON) !== 0;
    this.termios = { ...this.termios, ...next };
    const nowCanon = (this.termios.lflag & TermiosLFlag.ICANON) !== 0;
    if (wasCanon && !nowCanon && this.canonLine.length > 0) {
      this.flushCanonLine();
    }
    this.readiness.notify();
  }

  setWinsize(size: PtyWinsize): void {
    if (
      !Number.isInteger(size.rows) ||
      !Number.isInteger(size.cols) ||
      size.rows < 1 ||
      size.cols < 1 ||
      size.rows > 65535 ||
      size.cols > 65535
    ) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid PTY winsize");
    }
    this.winsize = { rows: size.rows, cols: size.cols };
    if (this.foregroundPgid > 0) {
      this.onSignal?.(this.foregroundPgid, SIGWINCH);
    }
  }

  setForegroundPgid(pgid: number): void {
    if (!Number.isInteger(pgid) || pgid <= 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid process group id");
    }
    this.foregroundPgid = pgid;
  }

  attachSession(sid: number, pgid: number): void {
    this.sessionId = sid;
    this.foregroundPgid = pgid;
  }

  /** Write from master into slave input (runs POSIX line discipline: ICRNL, ISIG, ICANON, ECHO). */
  writeFromMaster(bytes: Uint8Array): number {
    if (!this.masterOpen) throw new VfsErrnoError(Errno.EIO, "PTY master is closed");
    const isig = (this.termios.lflag & TermiosLFlag.ISIG) !== 0;
    const canon = (this.termios.lflag & TermiosLFlag.ICANON) !== 0;
    const echo = (this.termios.lflag & TermiosLFlag.ECHO) !== 0;
    const icrnl = (this.termios.iflag & TermiosIFlag.ICRNL) !== 0;

    let consumed = 0;
    for (let i = 0; i < bytes.byteLength; i++) {
      let b = bytes[i]!;
      if (icrnl && b === 0x0d) b = 0x0a;
      if (isig && this.handleSignalByte(b, echo)) {
        consumed++;
        continue;
      }
      if (canon) {
        this.handleCanonByte(b, echo);
        consumed++;
        continue;
      }
      if (!this.masterToSlave.pushByte(b)) break;
      if (echo) this.echoOutputByte(b);
      consumed++;
    }
    if (consumed > 0) this.readiness.notify();
    return consumed;
  }

  /** Write from slave into master output (applies OPOST | ONLCR when enabled). */
  writeFromSlave(bytes: Uint8Array): number {
    if (!this.masterOpen) throw new VfsErrnoError(Errno.EIO, "PTY master closed (hangup)");
    const opost = (this.termios.oflag & TermiosOFlag.OPOST) !== 0;
    const onlcr = opost && (this.termios.oflag & TermiosOFlag.ONLCR) !== 0;
    let consumed = 0;
    for (let i = 0; i < bytes.byteLength; i++) {
      const b = bytes[i]!;
      if (onlcr && b === 0x0a) {
        if (this.slaveToMaster.space < 2) break;
        this.slaveToMaster.pushByte(0x0d);
        this.slaveToMaster.pushByte(0x0a);
        consumed++;
        continue;
      }
      if (!this.slaveToMaster.pushByte(b)) break;
      consumed++;
    }
    if (consumed > 0) this.readiness.notify();
    return consumed;
  }

  consumeSlaveEofIfQueued(): boolean {
    if (!this.eofQueued) return false;
    this.eofQueued = false;
    return true;
  }

  hasSlaveReadable(): boolean {
    return this.masterToSlave.size > 0 || this.eofQueued || !this.masterOpen;
  }

  closeMaster(): void {
    if (!this.masterOpen) return;
    this.masterOpen = false;
    this.readiness.notify();
    this.checkDestroy();
  }

  retainSlave(): void {
    this.hadSlave = true;
    this.slaveRefs++;
  }

  releaseSlave(): void {
    this.slaveRefs = Math.max(0, this.slaveRefs - 1);
    this.readiness.notify();
    this.checkDestroy();
  }

  private checkDestroy(): void {
    if (!this.masterOpen && this.slaveRefs === 0) {
      this.onDestroy(this.id);
    }
  }

  private handleSignalByte(b: number, echo: boolean): boolean {
    let sig = 0;
    let echoChar = 0;
    if (this.termios.vintr !== 0 && b === this.termios.vintr) {
      sig = SIGINT;
      echoChar = 0x43; // 'C'
    } else if (this.termios.vquit !== 0 && b === this.termios.vquit) {
      sig = SIGQUIT;
      echoChar = 0x5c; // '\'
    } else if (this.termios.vsusp !== 0 && b === this.termios.vsusp) {
      sig = SIGTSTP;
      echoChar = 0x5a; // 'Z'
    }
    if (sig === 0) return false;
    this.canonLine.length = 0;
    this.masterToSlave.clear();
    if (echo) {
      this.slaveToMaster.pushByte(0x5e); // '^'
      this.slaveToMaster.pushByte(echoChar);
      this.echoOutputByte(0x0a);
    }
    if (this.foregroundPgid > 0) {
      this.onSignal?.(this.foregroundPgid, sig);
    }
    this.readiness.notify();
    return true;
  }

  private handleCanonByte(b: number, echo: boolean): void {
    if ((this.termios.verase !== 0 && b === this.termios.verase) || b === 0x08) {
      if (this.canonLine.length === 0) return;
      this.canonLine.pop();
      if (echo && (this.termios.lflag & TermiosLFlag.ECHOE) !== 0) {
        this.slaveToMaster.pushBytes(new Uint8Array([0x08, 0x20, 0x08]));
      }
      return;
    }
    if (this.termios.veof !== 0 && b === this.termios.veof) {
      if (this.canonLine.length > 0) this.flushCanonLine();
      else this.eofQueued = true;
      return;
    }
    if (this.canonLine.length < MAX_CANON_LINE_BYTES) {
      this.canonLine.push(b);
      if (echo) this.echoOutputByte(b);
    }
    if (b === 0x0a || this.canonLine.length >= MAX_CANON_LINE_BYTES) this.flushCanonLine();
  }

  private flushCanonLine(): void {
    for (const b of this.canonLine) {
      this.masterToSlave.pushByte(b);
    }
    this.canonLine.length = 0;
  }

  private echoOutputByte(b: number): void {
    const opost = (this.termios.oflag & TermiosOFlag.OPOST) !== 0;
    const onlcr = opost && (this.termios.oflag & TermiosOFlag.ONLCR) !== 0;
    if (onlcr && b === 0x0a) {
      this.slaveToMaster.pushByte(0x0d);
      this.slaveToMaster.pushByte(0x0a);
      return;
    }
    this.slaveToMaster.pushByte(b);
  }
}

/** Kernel PTY endpoint implementing `DevfsPtyHandle` for both master and slave descriptors. */
export class KernelPtyEndpoint implements DevfsPtyHandle {
  readonly id: number;
  private closed = false;

  constructor(
    readonly pair: KernelPtyPair,
    readonly role: "master" | "slave",
  ) {
    this.id = pair.id;
    if (role === "slave") pair.retainSlave();
  }

  readiness(): number {
    if (this.closed) return PollEvent.POLLHUP;
    let mask = 0;
    if (this.role === "master") {
      const slaveGone = this.pair.hadSlave && this.pair.slaveRefs === 0;
      if (this.pair.slaveToMaster.size > 0 || slaveGone) mask |= PollEvent.POLLIN;
      if (this.pair.masterToSlave.space > 0) mask |= PollEvent.POLLOUT;
      if (!this.pair.masterOpen || slaveGone) mask |= PollEvent.POLLHUP;
      return mask;
    }
    if (this.pair.hasSlaveReadable()) mask |= PollEvent.POLLIN;
    if (this.pair.masterOpen && this.pair.slaveToMaster.space > 0) mask |= PollEvent.POLLOUT;
    if (!this.pair.masterOpen) mask |= PollEvent.POLLHUP;
    return mask;
  }

  subscribeReadiness(listener: () => void): () => void {
    return this.pair.readiness.subscribe(listener);
  }

  async read(
    into: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "PTY endpoint is closed");
    if (into.byteLength === 0) return 0;

    const tryPop = (): number | undefined => {
      if (this.closed) return 0;
      if (this.role === "master") {
        if (this.pair.slaveToMaster.size > 0) {
          const n = this.pair.slaveToMaster.popInto(into);
          this.pair.readiness.notify();
          return n;
        }
        if (!this.pair.masterOpen || (this.pair.hadSlave && this.pair.slaveRefs === 0)) return 0;
        return undefined;
      }
      if (this.pair.masterToSlave.size > 0) {
        const n = this.pair.masterToSlave.popInto(into);
        this.pair.readiness.notify();
        return n;
      }
      if (this.pair.consumeSlaveEofIfQueued() || !this.pair.masterOpen) return 0;
      return undefined;
    };

    const immediate = tryPop();
    if (immediate !== undefined) return immediate;
    if (options?.nonBlock) throw new VfsErrnoError(Errno.EAGAIN, "PTY read would block");

    const waited = await this.pair.readiness.waitUntil(
      tryPop,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return waited ?? 0;
  }

  async write(
    bytes: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "PTY endpoint is closed");
    if (bytes.byteLength === 0) return 0;

    const tryPush = (): number | undefined => {
      if (this.closed) throw new VfsErrnoError(Errno.EBADF, "PTY endpoint is closed");
      const n =
        this.role === "master" ? this.pair.writeFromMaster(bytes) : this.pair.writeFromSlave(bytes);
      return n > 0 ? n : undefined;
    };

    const immediate = tryPush();
    if (immediate !== undefined) return immediate;
    if (options?.nonBlock) throw new VfsErrnoError(Errno.EAGAIN, "PTY write would block");

    const waited = await this.pair.readiness.waitUntil(
      tryPush,
      options?.signal ? { signal: options.signal } : undefined,
    );
    if (waited === undefined) throw new VfsErrnoError(Errno.EAGAIN, "PTY write timed out");
    return waited;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.role === "master") this.pair.closeMaster();
    else this.pair.releaseSlave();
  }
}

/**
 * Authoritative kernel PTY manager backing `/dev/ptmx`, `/dev/pts/<n>`, and `/dev/tty` (Spec §14 K8).
 */
export class KernelPtyManager {
  private readonly pairs = new Map<number, KernelPtyPair>();
  private nextPtyId = 0;
  private nextGeneration = 1n;

  constructor(private readonly onSignal?: KernelPtySignalCallback) {}

  allocatePair(owner: CallerContext): KernelPtyEndpoint {
    const id = this.nextPtyId++;
    const generation = this.nextGeneration++;
    const pair = new KernelPtyPair(id, generation, owner, this.onSignal, (deadId) => {
      this.pairs.delete(deadId);
    });
    this.pairs.set(id, pair);
    return new KernelPtyEndpoint(pair, "master");
  }

  getPair(id: number): KernelPtyPair | undefined {
    return this.pairs.get(id);
  }

  openSlave(id: number, expectedGeneration?: bigint): KernelPtyEndpoint {
    const pair = this.pairs.get(id);
    if (!pair || !pair.masterOpen) {
      throw new VfsErrnoError(Errno.ENOENT, `PTY slave /dev/pts/${id} is not active`);
    }
    if (expectedGeneration !== undefined && pair.generation !== expectedGeneration) {
      throw new VfsErrnoError(Errno.ENOENT, `PTY slave /dev/pts/${id} generation mismatch`);
    }
    return new KernelPtyEndpoint(pair, "slave");
  }

  listPtsDescriptors(): readonly DevfsPtsDescriptor[] {
    const out: DevfsPtsDescriptor[] = [];
    for (const pair of this.pairs.values()) {
      if (!pair.masterOpen) continue;
      out.push({
        id: pair.id,
        uid: pair.uid,
        gid: pair.gid,
        mode: pair.mode,
        generation: pair.generation,
      });
    }
    return out;
  }

  /** Wire this PTY manager directly into `DevfsDriver` (`/dev/ptmx`, `/dev/pts/<n>`, `/dev/tty`). */
  createDevfsHooks(getControllingPtyId?: (pid: number) => number | undefined): DevfsHooks {
    return {
      listPts: () => this.listPtsDescriptors(),
      statPts: (ptsId) => {
        const pair = this.pairs.get(ptsId);
        if (!pair || !pair.masterOpen) return undefined;
        return {
          id: pair.id,
          uid: pair.uid,
          gid: pair.gid,
          mode: pair.mode,
          generation: pair.generation,
        };
      },
      openPtmx: async (ctx) => this.allocatePair(ctx),
      openPts: async (_ctx, ptsId, gen) => this.openSlave(ptsId, gen),
      openTty: async (ctx) => {
        const cttyId = getControllingPtyId?.(ctx.pid);
        if (cttyId === undefined) {
          throw new VfsErrnoError(Errno.ENXIO, "Process has no controlling terminal");
        }
        return this.openSlave(cttyId);
      },
    };
  }
}
