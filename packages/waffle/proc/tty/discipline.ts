import type { Readiness } from "../../core/descriptors.js"
import { Signal } from "../types.js"
import {
  cloneTermios,
  createDefaultTermios,
  POSIX_VDISABLE,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MASTER_INGRESS_CAP,
  TTY_MAX_CANON_LINE,
  TTY_MAX_CANON_RECORDS,
  TTY_OUTPUT_CAP,
  TTY_READABLE_CAP,
  TtyFlushSelector,
  type Termios,
  type TtyWinsize,
} from "./table.js"

const EMPTY_BYTES = new Uint8Array(0)
/** ASCII control bytes the line discipline treats specially. */
const Ascii = {
  TAB: 0x09,
  LF: 0x0a,
  CR: 0x0d,
} as const

/** Fixed-capacity ring buffer for bounded TTY ingress and output queues. */
class ByteRing {
  private readonly buf: Uint8Array
  private head = 0
  private len = 0
  constructor(readonly capacity: number) {
    this.buf = new Uint8Array(capacity)
  }
  get size(): number {
    return this.len
  }
  get space(): number {
    return this.capacity - this.len
  }
  clear(): void {
    this.head = 0
    this.len = 0
  }
  peek(): number {
    return this.buf[this.head]!
  }
  popByte(): number {
    const b = this.buf[this.head]!
    this.head = (this.head + 1) % this.capacity
    this.len--
    return b
  }
  pushByte(b: number): boolean {
    if (this.len >= this.capacity) return false
    this.buf[(this.head + this.len) % this.capacity] = b & 0xff
    this.len++
    return true
  }
  pushSlice(src: Uint8Array, offset: number, maxCount: number): number {
    const take = Math.min(maxCount, this.space)
    if (take <= 0) return 0
    const tail = (this.head + this.len) % this.capacity
    const first = Math.min(take, this.capacity - tail)
    this.buf.set(src.subarray(offset, offset + first), tail)
    const rest = take - first
    if (rest > 0) this.buf.set(src.subarray(offset + first, offset + take), 0)
    this.len += take
    return take
  }
  popBytes(maxBytes: number): Uint8Array {
    const take = Math.min(maxBytes, this.len)
    if (take <= 0) return EMPTY_BYTES
    const out = new Uint8Array(take)
    const first = Math.min(take, this.capacity - this.head)
    out.set(this.buf.subarray(this.head, this.head + first), 0)
    const rest = take - first
    if (rest > 0) out.set(this.buf.subarray(0, rest), first)
    this.head = (this.head + take) % this.capacity
    this.len -= take
    return out
  }
}

type ReadableRecord =
  | { kind: "line"; bytes: Uint8Array; offset: number; end: number }
  | { kind: "eof" }

const RAW_CHUNK_BYTES = 4096

export type TtyReadOutcome =
  | { readonly kind: "data"; readonly bytes: Uint8Array; readonly signals: readonly number[] }
  | { readonly kind: "would-block" }
  | { readonly kind: "eio" }

export interface TtyWriteOutcome {
  readonly consumed: number
  readonly signals: readonly number[]
}

/**
 * Pure owner-realm POSIX line discipline and bounded TTY queues (K8 contract).
 * Never touches guest memory or locks; every state change happens synchronously inside one turn.
 */
export class TtyDiscipline {
  readonly masterIngress = new ByteRing(TTY_MASTER_INGRESS_CAP)
  readonly outputQueue = new ByteRing(TTY_OUTPUT_CAP)
  private readonly canonLine: number[] = []
  private records: ReadableRecord[] = []
  private recordHead = 0
  private readableBytes = 0
  private outputCol = 0
  private _inputEpoch = 0
  private _inputResetEpoch = 0
  private _termiosEpoch = 0
  private termios: Termios = createDefaultTermios()
  private winsize: TtyWinsize = { rows: 24, cols: 80, xpixel: 0, ypixel: 0 }

  masterOpen = true
  hadSlave = false
  slaveHolds = 0

  get inputEpoch(): number {
    return this._inputEpoch
  }
  get inputResetEpoch(): number {
    return this._inputResetEpoch
  }
  get termiosEpoch(): number {
    return this._termiosEpoch
  }
  getTermios(): Termios {
    return cloneTermios(this.termios)
  }
  getWinsize(): TtyWinsize {
    return { ...this.winsize }
  }
  setWinsize(next: TtyWinsize): boolean {
    const rows = next.rows & 0xffff
    const cols = next.cols & 0xffff
    const xpixel = next.xpixel & 0xffff
    const ypixel = next.ypixel & 0xffff
    const changed =
      rows !== this.winsize.rows ||
      cols !== this.winsize.cols ||
      xpixel !== this.winsize.xpixel ||
      ypixel !== this.winsize.ypixel
    this.winsize = { rows, cols, xpixel, ypixel }
    return changed
  }
  get isCanonical(): boolean {
    return (this.termios.lflag & TermiosLFlag.ICANON) !== 0
  }
  get vmin(): number {
    return this.termios.cc[TermiosCC.VMIN] ?? 1
  }
  get vtime(): number {
    return this.termios.cc[TermiosCC.VTIME] ?? 0
  }
  get tostop(): boolean {
    return (this.termios.lflag & TermiosLFlag.TOSTOP) !== 0
  }
  get readableCount(): number {
    return this.records.length - this.recordHead
  }
  get pendingOutputBytes(): number {
    return this.outputQueue.size
  }
  get fionreadBytes(): number {
    return this.readableBytes
  }
  get minOutputFree(): number {
    const opost = (this.termios.oflag & TermiosOFlag.OPOST) !== 0
    const onlcr = (this.termios.oflag & TermiosOFlag.ONLCR) !== 0
    return opost && onlcr ? 2 : 1
  }

  /** Apply termios immediately (caller handles TCSADRAIN/TCSAFLUSH wait/flush before calling). */
  setTermiosNow(next: Termios): readonly number[] {
    const wasCanon = this.isCanonical
    const prevVmin = this.vmin
    const prevVtime = this.vtime
    const copy = cloneTermios(next)
    this.termios = copy
    if (wasCanon !== this.isCanonical || prevVmin !== this.vmin || prevVtime !== this.vtime) {
      this._termiosEpoch++
    }
    if (wasCanon && !this.isCanonical) {
      this.stripEofRecords()
      this.drainCanonLineToRaw()
    }
    return this.drainIngress()
  }

  flush(selector: number): readonly number[] {
    if (selector === TtyFlushSelector.TCIFLUSH || selector === TtyFlushSelector.TCIOFLUSH) {
      this.masterIngress.clear()
      this.canonLine.length = 0
      this.clearReadable()
      this._inputResetEpoch++
    }
    if (selector === TtyFlushSelector.TCOFLUSH || selector === TtyFlushSelector.TCIOFLUSH) {
      this.outputQueue.clear()
      this.outputCol = 0
    }
    return this.drainIngress()
  }

  onMasterClose(): void {
    this.masterOpen = false
    this.masterIngress.clear()
    this.canonLine.length = 0
  }

  /** Drop the hung-up slave's unread input once its parked readers settled, as tty_vhangup does. */
  discardSlaveInput(): void {
    this.clearReadable()
  }

  clearAll(): void {
    this.masterIngress.clear()
    this.outputQueue.clear()
    this.canonLine.length = 0
    this.clearReadable()
    this.outputCol = 0
  }

  slaveReadiness(): Readiness {
    let readable: boolean
    if (!this.masterOpen) {
      readable = true
    } else if (this.isCanonical) {
      readable = this.readableCount > 0
    } else {
      const threshold = this.vtime > 0 ? 1 : Math.max(1, this.vmin)
      readable = this.readableBytes >= threshold
    }
    return {
      readable,
      writable: this.masterOpen && this.outputQueue.space >= this.minOutputFree,
      hangup: !this.masterOpen,
      nbytes: this.readableBytes,
    }
  }

  masterReadiness(): Readiness {
    const slaveGone = this.hadSlave && this.slaveHolds === 0
    return {
      readable: this.outputQueue.size > 0 || !this.masterOpen || slaveGone,
      writable: this.masterOpen && this.slaveHolds > 0 && this.masterIngress.space > 0,
      hangup: !this.masterOpen || slaveGone,
      nbytes: this.outputQueue.size,
    }
  }

  /** Master write: buffers into `masterIngress` and drains in strict byte order. */
  writeMaster(bytes: Uint8Array): TtyWriteOutcome {
    if (!this.masterOpen || bytes.byteLength === 0) return { consumed: 0, signals: [] }
    let consumed = 0
    const signals: number[] = []
    while (consumed < bytes.byteLength) {
      const added = this.masterIngress.pushSlice(bytes, consumed, bytes.byteLength - consumed)
      if (added === 0) break
      consumed += added
      const emitted = this.drainIngress()
      for (let i = 0; i < emitted.length; i++) signals.push(emitted[i]!)
    }
    return { consumed, signals }
  }

  /** Master read: pops from `outputQueue`, then resumes draining any echo-blocked ingress. */
  readMaster(maxBytes: number): TtyReadOutcome {
    if (maxBytes === 0) return { kind: "data", bytes: EMPTY_BYTES, signals: [] }
    if (this.outputQueue.size > 0) {
      const bytes = this.outputQueue.popBytes(maxBytes)
      const signals = this.drainIngress()
      return { kind: "data", bytes, signals }
    }
    if (!this.masterOpen || (this.hadSlave && this.slaveHolds === 0)) return { kind: "eio" }
    return { kind: "would-block" }
  }

  /** Slave write: transforms through OPOST/ONOCR/OCRNL/ONLCR/ONLRET without tearing CRLF. */
  writeSlave(bytes: Uint8Array): number {
    if (!this.masterOpen) return -1
    if (bytes.byteLength === 0) return 0
    let consumed = 0
    for (let i = 0; i < bytes.byteLength; i++) {
      const b = bytes[i]!
      const needed = this.outputExpandedLength(b)
      if (needed > this.outputQueue.space) break
      this.emitOutputByteUnchecked(b)
      consumed++
    }
    return consumed
  }

  /** Compute the free space required in `outputQueue` for the first byte of `bytes`. */
  neededSlaveWriteSpace(firstByte: number): number {
    return this.outputExpandedLength(firstByte)
  }

  /**
   * Slave read implementing canonical record/EOF ordering and all 4 raw VMIN/VTIME modes.
   * Zero-length reads return 0 strictly before inspecting or popping any queued EOF record. A
   * hung-up slave, whose master closed, reads end-of-file, as Linux's hung_up_tty_read does.
   */
  readSlave(maxBytes: number, timerExpired = false, nonBlock = false): TtyReadOutcome {
    if (maxBytes === 0 || !this.masterOpen) return { kind: "data", bytes: EMPTY_BYTES, signals: [] }
    if (this.isCanonical) return this.readSlaveCanonical(maxBytes)
    return this.readSlaveRaw(maxBytes, timerExpired, nonBlock)
  }

  /**
   * A slave read parked when the master closed returns the bytes it was waiting on more of, or
   * EIO with none, as Linux's n_tty_read does once the other side closes.
   */
  readHungUpSlave(maxBytes: number): TtyReadOutcome {
    if (this.isCanonical) {
      return this.readableCount > 0 ? this.readSlaveCanonical(maxBytes) : { kind: "eio" }
    }
    if (this.readableBytes === 0) return { kind: "eio" }
    return { kind: "data", bytes: this.popRawBytes(maxBytes), signals: [] }
  }

  /** Strict ingress-order discipline drain. Stops at the first byte that cannot commit. */
  drainIngress(): number[] {
    const signals: number[] = []
    if (!this.isCanonical && this.canonLine.length > 0) {
      this.drainCanonLineToRaw()
      if (this.canonLine.length > 0) return signals
    }
    while (this.masterIngress.size > 0) {
      const raw = this.masterIngress.peek()
      const step = this.tryCommitIngressByte(raw)
      if (!step.committed) break
      this.masterIngress.popByte()
      if (step.signal !== 0) signals.push(step.signal)
    }
    return signals
  }

  private readSlaveCanonical(maxBytes: number): TtyReadOutcome {
    if (this.readableCount === 0) return { kind: "would-block" }
    const head = this.records[this.recordHead]!
    if (head.kind === "eof") {
      this.popRecord()
      const signals = this.drainIngress()
      return { kind: "data", bytes: EMPTY_BYTES, signals }
    }
    const avail = head.end - head.offset
    const take = Math.min(maxBytes, avail)
    const out = head.bytes.slice(head.offset, head.offset + take)
    head.offset += take
    this.readableBytes -= take
    if (head.offset >= head.end) this.popRecord()
    const signals = this.drainIngress()
    return { kind: "data", bytes: out, signals }
  }

  private readSlaveRaw(maxBytes: number, timerExpired: boolean, nonBlock: boolean): TtyReadOutcome {
    const vmin = this.vmin
    const vtime = this.vtime
    const target = Math.min(maxBytes, vmin)

    if (this.readableBytes === 0) {
      if (nonBlock) return { kind: "would-block" }
      if ((vmin === 0 && vtime === 0) || (vmin === 0 && timerExpired)) {
        return { kind: "data", bytes: EMPTY_BYTES, signals: [] }
      }
      return { kind: "would-block" }
    }

    const satisfied = nonBlock || timerExpired || vmin === 0 || this.readableBytes >= target
    if (!satisfied) return { kind: "would-block" }

    const bytes = this.popRawBytes(maxBytes)
    const signals = this.drainIngress()
    return { kind: "data", bytes, signals }
  }

  private popRawBytes(maxBytes: number): Uint8Array {
    const limit = Math.min(maxBytes, this.readableBytes)
    const out = new Uint8Array(limit)
    let copied = 0
    while (copied < limit && this.readableCount > 0) {
      const head = this.records[this.recordHead]!
      if (head.kind === "eof") {
        this.popRecord()
        continue
      }
      const avail = head.end - head.offset
      const take = Math.min(limit - copied, avail)
      out.set(head.bytes.subarray(head.offset, head.offset + take), copied)
      head.offset += take
      copied += take
      this.readableBytes -= take
      if (head.offset >= head.end) this.popRecord()
    }
    return copied === limit ? out : out.subarray(0, copied)
  }

  private tryCommitIngressByte(raw: number): {
    readonly committed: boolean
    readonly signal: number
  } {
    const iflag = this.termios.iflag
    let b = (iflag & TermiosIFlag.ISTRIP) !== 0 ? raw & 0x7f : raw
    if (b === Ascii.CR && (iflag & TermiosIFlag.IGNCR) !== 0) return { committed: true, signal: 0 }
    if (b === Ascii.CR && (iflag & TermiosIFlag.ICRNL) !== 0) b = Ascii.LF
    else if (b === Ascii.LF && (iflag & TermiosIFlag.INLCR) !== 0) b = Ascii.CR

    if ((this.termios.lflag & TermiosLFlag.ISIG) !== 0) {
      const sig = this.matchSignalByte(b)
      if (sig !== 0) return this.tryCommitSignalByte(b, sig)
    }
    if (this.isCanonical) {
      return { committed: this.tryCommitCanonByte(b), signal: 0 }
    }
    return { committed: this.tryCommitRawByte(b), signal: 0 }
  }

  private matchSignalByte(b: number): number {
    if (b === POSIX_VDISABLE) return 0
    if (b === this.termios.cc[TermiosCC.VINTR]) return Signal.SIGINT
    if (b === this.termios.cc[TermiosCC.VQUIT]) return Signal.SIGQUIT
    if (b === this.termios.cc[TermiosCC.VSUSP]) return Signal.SIGTSTP
    return 0
  }

  private tryCommitSignalByte(
    b: number,
    signal: number,
  ): { readonly committed: boolean; readonly signal: number } {
    const echo = (this.termios.lflag & TermiosLFlag.ECHO) !== 0
    const echoBytes = echo ? this.echoSequenceForControl(b) : EMPTY_BYTES
    if (echo && !this.canEmitSequence(echoBytes)) return { committed: false, signal: 0 }
    if ((this.termios.lflag & TermiosLFlag.NOFLSH) === 0) {
      this.canonLine.length = 0
      this.clearReadable()
    }
    if (echo) this.emitSequenceUnchecked(echoBytes)
    return { committed: true, signal }
  }

  private tryCommitCanonByte(b: number): boolean {
    const lflag = this.termios.lflag
    const echo = (lflag & TermiosLFlag.ECHO) !== 0
    const verase = this.termios.cc[TermiosCC.VERASE] ?? POSIX_VDISABLE
    const vkill = this.termios.cc[TermiosCC.VKILL] ?? POSIX_VDISABLE
    const veof = this.termios.cc[TermiosCC.VEOF] ?? POSIX_VDISABLE
    const veol = this.termios.cc[TermiosCC.VEOL] ?? POSIX_VDISABLE

    if ((verase !== POSIX_VDISABLE && b === verase) || b === 0x08) {
      return this.tryCanonErase(echo, (lflag & TermiosLFlag.ECHOE) !== 0)
    }
    if (vkill !== POSIX_VDISABLE && b === vkill) {
      return this.tryCanonKill(echo, (lflag & TermiosLFlag.ECHOK) !== 0)
    }
    if (veof !== POSIX_VDISABLE && b === veof) {
      return this.tryCanonEof()
    }
    if (b === Ascii.LF || (veol !== POSIX_VDISABLE && b === veol)) {
      const echoNl = echo || (b === Ascii.LF && (lflag & TermiosLFlag.ECHONL) !== 0)
      return this.tryCanonTerminator(b, echoNl)
    }
    return this.tryCanonOrdinary(b, echo)
  }

  private tryCanonErase(echo: boolean, echoe: boolean): boolean {
    if (this.canonLine.length === 0) return true
    if (echo && echoe) {
      if (this.outputQueue.space < 3) return false
      this.emitOutputByteUnchecked(0x08)
      this.emitOutputByteUnchecked(0x20)
      this.emitOutputByteUnchecked(0x08)
    }
    this.canonLine.pop()
    return true
  }

  private tryCanonKill(echo: boolean, echok: boolean): boolean {
    if (this.canonLine.length === 0) return true
    if (echo && echok) {
      if (this.outputExpandedLength(Ascii.LF) > this.outputQueue.space) return false
      this.emitOutputByteUnchecked(Ascii.LF)
    }
    this.canonLine.length = 0
    return true
  }

  private tryCanonEof(): boolean {
    if (this.readableCount >= TTY_MAX_CANON_RECORDS) return false
    if (this.canonLine.length === 0) {
      this.pushRecord({ kind: "eof" })
      return true
    }
    if (this.readableBytes + this.canonLine.length > TTY_READABLE_CAP) return false
    const bytes = new Uint8Array(this.canonLine)
    this.canonLine.length = 0
    this.pushRecord({ kind: "line", bytes, offset: 0, end: bytes.byteLength })
    return true
  }

  private tryCanonTerminator(b: number, echoNl: boolean): boolean {
    if (
      this.readableCount >= TTY_MAX_CANON_RECORDS ||
      this.readableBytes + this.canonLine.length + 1 > TTY_READABLE_CAP
    ) {
      return false
    }
    if (echoNl && this.outputExpandedLength(b) > this.outputQueue.space) return false
    this.canonLine.push(b)
    if (echoNl) this.emitOutputByteUnchecked(b)
    const bytes = new Uint8Array(this.canonLine)
    this.canonLine.length = 0
    this.pushRecord({ kind: "line", bytes, offset: 0, end: bytes.byteLength })
    return true
  }

  private tryCanonOrdinary(b: number, echo: boolean): boolean {
    if (this.canonLine.length >= TTY_MAX_CANON_LINE - 1) {
      if ((this.termios.iflag & TermiosIFlag.IMAXBEL) !== 0) {
        if (this.outputQueue.space < 1) return false
        this.emitOutputByteUnchecked(0x07)
      }
      return true
    }
    if (echo) {
      const seq = this.echoSequenceForData(b)
      if (!this.canEmitSequence(seq)) return false
      this.emitSequenceUnchecked(seq)
    }
    this.canonLine.push(b)
    return true
  }

  private tryCommitRawByte(b: number): boolean {
    if (this.readableBytes >= TTY_READABLE_CAP) return false
    const canAppendTail = this.canAppendRawTail()
    if (!canAppendTail && this.readableCount >= TTY_MAX_CANON_RECORDS) return false
    const echo = (this.termios.lflag & TermiosLFlag.ECHO) !== 0
    if (echo) {
      const seq = this.echoSequenceForData(b)
      if (!this.canEmitSequence(seq)) return false
      this.emitSequenceUnchecked(seq)
    }
    this.appendRawByte(b)
    return true
  }

  private canAppendRawTail(): boolean {
    if (this.readableCount === 0) return false
    const tail = this.records[this.records.length - 1]!
    return tail.kind === "line" && tail.end < tail.bytes.byteLength
  }

  private appendRawByte(b: number): void {
    const tail = this.readableCount > 0 ? this.records[this.records.length - 1] : undefined
    if (tail && tail.kind === "line" && tail.end < tail.bytes.byteLength) {
      tail.bytes[tail.end++] = b
      this.readableBytes++
      this._inputEpoch++
      return
    }
    const buf = new Uint8Array(RAW_CHUNK_BYTES)
    buf[0] = b
    this.pushRecord({ kind: "line", bytes: buf, offset: 0, end: 1 })
  }

  /** Remove canonical-only EOF records when switching to raw mode, preserving all byte order. */
  private stripEofRecords(): void {
    if (this.readableCount === 0) return
    const kept: ReadableRecord[] = []
    for (let i = this.recordHead; i < this.records.length; i++) {
      const rec = this.records[i]!
      if (rec.kind === "line") kept.push(rec)
    }
    this.records = kept
    this.recordHead = 0
  }

  /** Move pending canonical edit bytes into readable records without dropping or overtaking bytes. */
  private drainCanonLineToRaw(): void {
    const free = TTY_READABLE_CAP - this.readableBytes
    if (free <= 0 || this.canonLine.length === 0) return
    const take = Math.min(free, this.canonLine.length)
    const bytes = new Uint8Array(this.canonLine.slice(0, take))
    const tail = this.readableCount > 0 ? this.records[this.records.length - 1] : undefined
    if (this.readableCount >= TTY_MAX_CANON_RECORDS && tail && tail.kind === "line") {
      const existing = tail.end - tail.offset
      const merged = new Uint8Array(existing + bytes.byteLength)
      merged.set(tail.bytes.subarray(tail.offset, tail.end), 0)
      merged.set(bytes, existing)
      tail.bytes = merged
      tail.offset = 0
      tail.end = merged.byteLength
      this.readableBytes += bytes.byteLength
      this._inputEpoch++
      this.canonLine.splice(0, take)
      return
    }
    if (this.readableCount < TTY_MAX_CANON_RECORDS) {
      this.pushRecord({ kind: "line", bytes, offset: 0, end: bytes.byteLength })
      this.canonLine.splice(0, take)
    }
  }

  private echoSequenceForControl(b: number): Uint8Array {
    if ((this.termios.lflag & TermiosLFlag.ECHOCTL) !== 0 && b < 0x20) {
      return new Uint8Array([0x5e, b + 0x40, Ascii.LF])
    }
    return new Uint8Array([b, Ascii.LF])
  }

  private echoSequenceForData(b: number): Uint8Array {
    if (
      (this.termios.lflag & TermiosLFlag.ECHOCTL) !== 0 &&
      b < 0x20 &&
      b !== Ascii.TAB &&
      b !== Ascii.LF &&
      b !== Ascii.CR
    ) {
      return new Uint8Array([0x5e, b + 0x40])
    }
    return new Uint8Array([b])
  }

  private canEmitSequence(seq: Uint8Array): boolean {
    let col = this.outputCol
    let needed = 0
    for (let i = 0; i < seq.byteLength; i++) {
      const step = this.expandedForCol(seq[i]!, col)
      needed += step.len
      col = step.nextCol
    }
    return needed <= this.outputQueue.space
  }

  private emitSequenceUnchecked(seq: Uint8Array): void {
    for (let i = 0; i < seq.byteLength; i++) this.emitOutputByteUnchecked(seq[i]!)
  }

  private outputExpandedLength(b: number): number {
    return this.expandedForCol(b, this.outputCol).len
  }

  private expandedForCol(
    b: number,
    col: number,
  ): { readonly len: number; readonly nextCol: number } {
    const oflag = this.termios.oflag
    if ((oflag & TermiosOFlag.OPOST) === 0) return { len: 1, nextCol: col }
    if (b === Ascii.LF) {
      if ((oflag & TermiosOFlag.ONLCR) !== 0) return { len: 2, nextCol: 0 }
      return { len: 1, nextCol: (oflag & TermiosOFlag.ONLRET) !== 0 ? 0 : col }
    }
    if (b === Ascii.CR) {
      if ((oflag & TermiosOFlag.ONOCR) !== 0 && col === 0) return { len: 0, nextCol: 0 }
      if ((oflag & TermiosOFlag.OCRNL) !== 0) {
        return { len: 1, nextCol: (oflag & TermiosOFlag.ONLRET) !== 0 ? 0 : col }
      }
      return { len: 1, nextCol: 0 }
    }
    if (b === 0x08) return { len: 1, nextCol: col > 0 ? col - 1 : 0 }
    if (b >= 0x20 && b < 0x7f) return { len: 1, nextCol: col + 1 }
    return { len: 1, nextCol: col }
  }

  private emitOutputByteUnchecked(b: number): void {
    const oflag = this.termios.oflag
    if ((oflag & TermiosOFlag.OPOST) === 0) {
      this.outputQueue.pushByte(b)
      return
    }
    if (b === Ascii.LF) {
      if ((oflag & TermiosOFlag.ONLCR) !== 0) {
        this.outputQueue.pushByte(Ascii.CR)
        this.outputQueue.pushByte(Ascii.LF)
        this.outputCol = 0
        return
      }
      this.outputQueue.pushByte(Ascii.LF)
      if ((oflag & TermiosOFlag.ONLRET) !== 0) this.outputCol = 0
      return
    }
    if (b === Ascii.CR) {
      if ((oflag & TermiosOFlag.ONOCR) !== 0 && this.outputCol === 0) return
      if ((oflag & TermiosOFlag.OCRNL) !== 0) {
        this.outputQueue.pushByte(Ascii.LF)
        if ((oflag & TermiosOFlag.ONLRET) !== 0) this.outputCol = 0
        return
      }
      this.outputQueue.pushByte(Ascii.CR)
      this.outputCol = 0
      return
    }
    if (b === 0x08) {
      this.outputQueue.pushByte(0x08)
      if (this.outputCol > 0) this.outputCol--
      return
    }
    this.outputQueue.pushByte(b)
    if (b >= 0x20 && b < 0x7f) this.outputCol++
  }

  private pushRecord(rec: ReadableRecord): void {
    this.records.push(rec)
    if (rec.kind === "line") {
      this.readableBytes += rec.end - rec.offset
      this._inputEpoch++
    }
  }

  private popRecord(): void {
    this.recordHead++
    if (this.recordHead >= this.records.length) {
      this.records = []
      this.recordHead = 0
      return
    }
    if (this.recordHead >= 256 && this.recordHead * 2 >= this.records.length) {
      this.records = this.records.slice(this.recordHead)
      this.recordHead = 0
    }
  }

  private clearReadable(): void {
    this.records = []
    this.recordHead = 0
    this.readableBytes = 0
  }
}
