import { describe, expect, test } from "bun:test";
import { TtyDiscipline } from "../proc/tty/discipline.js";
import {
  createDefaultTermios,
  decodeTermios,
  decodeWinsize,
  encodeTermios,
  encodeWinsize,
  POSIX_VDISABLE,
  TERMIOS_BYTES,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MASTER_INGRESS_CAP,
  TTY_MAX_CANON_LINE,
  TTY_MAX_CANON_RECORDS,
  TTY_OUTPUT_CAP,
  TtyFlushSelector,
  WINSIZE_BYTES,
} from "../proc/tty/table.js";
import { Signal } from "../proc/types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function openDiscipline(): TtyDiscipline {
  const d = new TtyDiscipline();
  d.hadSlave = true;
  d.slaveHolds = 1;
  return d;
}

function readAllSlave(d: TtyDiscipline, maxChunk = 4096): string {
  const parts: string[] = [];
  for (;;) {
    const res = d.readSlave(maxChunk, false, true);
    if (res.kind !== "data" || res.bytes.byteLength === 0) break;
    parts.push(dec.decode(res.bytes));
  }
  return parts.join("");
}

function readAllMaster(d: TtyDiscipline, maxChunk = 65_536): string {
  const parts: string[] = [];
  for (;;) {
    const res = d.readMaster(maxChunk);
    if (res.kind !== "data" || res.bytes.byteLength === 0) break;
    parts.push(dec.decode(res.bytes));
  }
  return parts.join("");
}

describe("TTY termios & winsize wire codecs", () => {
  test("60-byte musl struct termios and 8-byte struct winsize round-trip at exact offsets", () => {
    const t = createDefaultTermios();
    t.iflag = TermiosIFlag.ICRNL | TermiosIFlag.ISTRIP;
    t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONLCR;
    t.cflag = 0x1234_5678;
    t.lflag = TermiosLFlag.ICANON | TermiosLFlag.ECHO | TermiosLFlag.ISIG;
    t.line = 7;
    t.cc[TermiosCC.VMIN] = 3;
    t.cc[TermiosCC.VTIME] = 5;
    t.cc[TermiosCC.VINTR] = 0x03;
    t.ispeed = 38400;
    t.ospeed = 115200;

    const buf = new Uint8Array(TERMIOS_BYTES);
    encodeTermios(t, buf);
    const view = new DataView(buf.buffer);
    expect(view.getUint32(0, true)).toBe(t.iflag);
    expect(view.getUint32(4, true)).toBe(t.oflag);
    expect(view.getUint32(8, true)).toBe(t.cflag);
    expect(view.getUint32(12, true)).toBe(t.lflag);
    expect(buf[16]).toBe(7);
    expect(buf[17 + TermiosCC.VMIN]).toBe(3);
    expect(buf[17 + TermiosCC.VTIME]).toBe(5);
    expect(view.getUint32(52, true)).toBe(38400);
    expect(view.getUint32(56, true)).toBe(115200);

    const decoded = decodeTermios(buf);
    expect(decoded.iflag).toBe(t.iflag);
    expect(decoded.oflag).toBe(t.oflag);
    expect(decoded.cflag).toBe(t.cflag);
    expect(decoded.lflag).toBe(t.lflag);
    expect(decoded.line).toBe(7);
    expect(decoded.cc[TermiosCC.VMIN]).toBe(3);
    expect(decoded.cc[TermiosCC.VTIME]).toBe(5);
    expect(decoded.ispeed).toBe(38400);
    expect(decoded.ospeed).toBe(115200);

    const wsBuf = new Uint8Array(WINSIZE_BYTES);
    encodeWinsize({ rows: 42, cols: 132, xpixel: 1056, ypixel: 672 }, wsBuf);
    expect(decodeWinsize(wsBuf)).toEqual({ rows: 42, cols: 132, xpixel: 1056, ypixel: 672 });
  });
});

describe("TTY line discipline — canonical mode, EOF, FIONREAD, and caps", () => {
  test("canonical line editing (VERASE, VKILL, ICRNL, ECHO, ONLCR)", () => {
    const d = openDiscipline();
    const w = d.writeMaster(enc.encode("helx\x7flo\r"));
    expect(w.consumed).toBe(8);
    expect(w.signals).toEqual([]);

    const r = d.readSlave(64);
    expect(r.kind).toBe("data");
    if (r.kind === "data") expect(dec.decode(r.bytes)).toBe("hello\n");
    expect(readAllMaster(d)).toBe("helx\b \blo\r\n");

    // VKILL (^U) erases current line
    d.writeMaster(enc.encode("abc\x15ok\n"));
    const r2 = d.readSlave(64);
    expect(r2.kind).toBe("data");
    if (r2.kind === "data") expect(dec.decode(r2.bytes)).toBe("ok\n");
  });

  test("partial line reads by two readers stay within head record without crossing lines", () => {
    const d = openDiscipline();
    d.writeMaster(enc.encode("abcdef\n1234\n"));

    const r1 = d.readSlave(3);
    expect(r1.kind).toBe("data");
    if (r1.kind === "data") expect(dec.decode(r1.bytes)).toBe("abc");

    const r2 = d.readSlave(10);
    expect(r2.kind).toBe("data");
    if (r2.kind === "data") expect(dec.decode(r2.bytes)).toBe("def\n");

    const r3 = d.readSlave(10);
    expect(r3.kind).toBe("data");
    if (r3.kind === "data") expect(dec.decode(r3.bytes)).toBe("1234\n");
  });

  test("K8 EOF-only poll, zero-length read non-consumption, and ordered VEOF between lines", () => {
    const d = openDiscipline();
    d.writeMaster(enc.encode("line1\n\x04line2\n"));

    // FIONREAD sums all line bytes skipping the EOF record
    expect(d.fionreadBytes).toBe("line1\n".length + "line2\n".length);

    const first = d.readSlave(64);
    expect(first.kind).toBe("data");
    if (first.kind === "data") expect(dec.decode(first.bytes)).toBe("line1\n");

    // Now the EOF record is at the head of the readable queue.
    const rd = d.slaveReadiness();
    expect(rd.readable).toBe(true);
    expect(rd.hangup).toBe(false);
    expect(d.fionreadBytes).toBe("line2\n".length);

    // Zero-length read returns 0 BEFORE inspecting or consuming the EOF record!
    const zero = d.readSlave(0);
    expect(zero.kind).toBe("data");
    if (zero.kind === "data") expect(zero.bytes.byteLength).toBe(0);

    // The EOF record is still at head and consumed by the next nonzero read (0 bytes)!
    const eof = d.readSlave(64);
    expect(eof).toEqual({ kind: "data", bytes: new Uint8Array(0), signals: [] });

    const second = d.readSlave(64);
    expect(second.kind).toBe("data");
    if (second.kind === "data") expect(dec.decode(second.bytes)).toBe("line2\n");
  });

  test("standalone EOF-only queue reports readable with nbytes=0 and preserves EOF across read(0)", () => {
    const d = openDiscipline();
    d.writeMaster(new Uint8Array([0x04]));

    const rd = d.slaveReadiness();
    expect(rd.readable).toBe(true);
    expect(rd.nbytes).toBe(0);
    expect(rd.hangup).toBe(false);

    const zero = d.readSlave(0);
    expect(zero.kind).toBe("data");
    if (zero.kind === "data") expect(zero.bytes.byteLength).toBe(0);
    expect(d.slaveReadiness().readable).toBe(true);

    expect(d.readSlave(8)).toEqual({ kind: "data", bytes: new Uint8Array(0), signals: [] });
    expect(d.slaveReadiness().readable).toBe(false);
    expect(d.readSlave(8)).toEqual({ kind: "would-block" });
  });

  test("MAX_CANON does not flush early before terminator and preserves trailing newline with IMAXBEL", () => {
    const d = openDiscipline();
    const t = d.getTermios();
    t.iflag |= TermiosIFlag.IMAXBEL;
    t.lflag &= ~TermiosLFlag.ECHO;
    d.setTermiosNow(t);

    const flood = new Uint8Array(TTY_MAX_CANON_LINE + 50).fill(0x61); // 'a' * 4146
    d.writeMaster(flood);
    expect(d.readSlave(64)).toEqual({ kind: "would-block" });
    // IMAXBEL emitted BEL (\x07) into output queue
    expect(readAllMaster(d)).toContain("\x07");

    d.writeMaster(enc.encode("\n"));
    const line = d.readSlave(TTY_MAX_CANON_LINE);
    expect(line.kind).toBe("data");
    if (line.kind === "data") {
      expect(line.bytes.byteLength).toBe(TTY_MAX_CANON_LINE);
      expect(line.bytes[TTY_MAX_CANON_LINE - 1]).toBe(0x0a);
    }
  });

  test("ICANON -> raw -> ICANON at full 4096 record cap never drops bytes or exceeds cap", () => {
    const d = openDiscipline();
    const t = d.getTermios();
    t.lflag &= ~TermiosLFlag.ECHO;
    d.setTermiosNow(t);

    const newlines = new Uint8Array(TTY_MAX_CANON_RECORDS - 1).fill(0x0a);
    expect(d.writeMaster(newlines).consumed).toBe(TTY_MAX_CANON_RECORDS - 1);
    expect(d.writeMaster(enc.encode("tail")).consumed).toBe(4);

    // Disable ICANON -> flushes "tail" into record 4096
    const raw = d.getTermios();
    raw.lflag &= ~TermiosLFlag.ICANON;
    d.setTermiosNow(raw);

    // Re-enable ICANON -> queue is at 4096 records; new line stays in ingress until drained
    const canon = d.getTermios();
    canon.lflag |= TermiosLFlag.ICANON;
    d.setTermiosNow(canon);
    d.writeMaster(enc.encode("z\n"));
    expect(d.fionreadBytes).toBe(TTY_MAX_CANON_RECORDS - 1 + 4);

    // Drain everything; "tail" and "z\n" both arrive intact in order
    let collected = "";
    for (let i = 0; i < TTY_MAX_CANON_RECORDS + 5; i++) {
      const r = d.readSlave(64);
      if (r.kind !== "data" || r.bytes.byteLength === 0) break;
      collected += dec.decode(r.bytes);
    }
    expect(collected.endsWith("tailz\n")).toBe(true);
  });
});

describe("TTY line discipline — strict byte-order ingress, OPOST, raw VMIN/VTIME, and flush", () => {
  test("control byte behind blocked echo output never skips ahead to fire ISIG early", () => {
    const d = openDiscipline();
    // Fill output queue completely so ECHO cannot emit even 1 byte
    const filler = new Uint8Array(TTY_OUTPUT_CAP).fill(0x58);
    expect(d.writeSlave(filler)).toBe(TTY_OUTPUT_CAP);

    // Master writes "a\n" followed by ^C. Because ECHO needs output space for 'a',
    // drainIngress must stop BEFORE consuming ^C!
    const w = d.writeMaster(new Uint8Array([0x61, 0x0a, 0x03]));
    expect(w.consumed).toBe(3);
    expect(w.signals).toEqual([]);
    expect(d.readSlave(16)).toEqual({ kind: "would-block" });

    // Drain only 1 byte of output -> 'a' echoes, still not enough for '\r\n' on '\n', so ^C STILL has not fired!
    const one = d.readMaster(1);
    expect(one.kind).toBe("data");
    if (one.kind === "data") expect(one.signals).toEqual([]);

    // Drain the rest of output -> '\n' echoes and commits "a\n", THEN ^C fires SIGINT!
    const rest = d.readMaster(TTY_OUTPUT_CAP + 16);
    expect(rest.kind).toBe("data");
    if (rest.kind === "data") expect(rest.signals).toEqual([Signal.SIGINT]);
    expect(d.readSlave(16)).toEqual({ kind: "would-block" }); // NOFLSH is clear -> ^C flushed "a\n"
  });

  test("mode change with outstanding ingress re-processes buffered ingress under new mode", () => {
    const d = openDiscipline();
    // Block echo by filling output queue
    d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x41));
    d.writeMaster(enc.encode("hi\x03"));
    expect(d.slaveReadiness().readable).toBe(false);

    // Turn off ECHO, ICANON, and ISIG -> ingress drains immediately as raw bytes including 0x03!
    const raw = d.getTermios();
    raw.lflag &= ~(TermiosLFlag.ECHO | TermiosLFlag.ICANON | TermiosLFlag.ISIG);
    const signals = d.setTermiosNow(raw);
    expect(signals).toEqual([]);
    const res = d.readSlave(16);
    expect(res.kind).toBe("data");
    if (res.kind === "data") expect(Array.from(res.bytes)).toEqual([0x68, 0x69, 0x03]);
  });

  test("VSUSP defaults to 0x1a (^Z), delivers SIGTSTP with ISIG, and can be disabled with POSIX_VDISABLE", () => {
    const d = openDiscipline();
    const t = d.getTermios();
    expect(t.cc[TermiosCC.VSUSP]).toBe(0x1a);

    const w = d.writeMaster(new Uint8Array([0x1a]));
    expect(w.signals).toEqual([Signal.SIGTSTP]);
    expect(readAllMaster(d)).toBe("^Z\r\n");
    expect(d.readSlave(16)).toEqual({ kind: "would-block" });

    // Setting VSUSP to POSIX_VDISABLE (0) disables Ctrl-Z and passes 0x1a through.
    t.cc[TermiosCC.VSUSP] = POSIX_VDISABLE;
    d.setTermiosNow(t);
    expect(d.getTermios().cc[TermiosCC.VSUSP]).toBe(POSIX_VDISABLE);

    const w2 = d.writeMaster(new Uint8Array([0x1a, 0x0a]));
    expect(w2.signals).toEqual([]);
    const res = d.readSlave(16);
    expect(res.kind).toBe("data");
    if (res.kind === "data") expect(Array.from(res.bytes)).toEqual([0x1a, 0x0a]);
  });

  test("OPOST: ONLCR never tears CRLF, ONOCR skips CR at col 0, OCRNL and ONLRET track column", () => {
    const d = openDiscipline();
    // Fill output queue leaving exactly 1 byte free
    expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP - 1).fill(0x61))).toBe(TTY_OUTPUT_CAP - 1);
    // Writing "\n" with ONLCR needs 2 bytes (\r\n), so it must NOT emit a torn '\r'!
    expect(d.writeSlave(enc.encode("\n"))).toBe(0);
    // Free 1 more byte (2 bytes total) -> "\r\n" writes atomically
    expect(d.readMaster(1).kind).toBe("data");
    expect(d.writeSlave(enc.encode("\n"))).toBe(1);
    const drained = readAllMaster(d);
    expect(drained.endsWith("\r\n")).toBe(true);

    // ONOCR skips '\r' at column 0, emits '\r' at column > 0
    const t = d.getTermios();
    t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONOCR;
    d.setTermiosNow(t);
    expect(d.writeSlave(enc.encode("\rA\r"))).toBe(3);
    expect(readAllMaster(d)).toBe("A\r");

    // OCRNL translates '\r' -> '\n' and resets col; ONLRET resets col on '\n'
    t.oflag = TermiosOFlag.OPOST | TermiosOFlag.OCRNL | TermiosOFlag.ONOCR | TermiosOFlag.ONLRET;
    d.setTermiosNow(t);
    expect(d.writeSlave(enc.encode("X\r\r"))).toBe(3);
    expect(readAllMaster(d)).toBe("X\n");
  });

  test("raw mode VMIN/VTIME matrix: (0,0), (N,0), (0,T), (N,T)", () => {
    const d = openDiscipline();
    const setRaw = (vmin: number, vtime: number) => {
      const t = d.getTermios();
      t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO);
      t.cc[TermiosCC.VMIN] = vmin;
      t.cc[TermiosCC.VTIME] = vtime;
      d.setTermiosNow(t);
    };

    // Case 1: VMIN=0, VTIME=0 -> returns 0 immediately on empty, or data if present
    setRaw(0, 0);
    expect(d.readSlave(8, false, false)).toEqual({
      kind: "data",
      bytes: new Uint8Array(0),
      signals: [],
    });
    d.writeMaster(enc.encode("ab"));
    expect(readAllSlave(d)).toBe("ab");

    // Case 2: VMIN=3, VTIME=0 -> blocks until min(VMIN, maxBytes) bytes available
    setRaw(3, 0);
    d.writeMaster(enc.encode("xy"));
    expect(d.readSlave(8, false, false)).toEqual({ kind: "would-block" });
    // If caller asks for only 2 bytes, min(3, 2) = 2 is satisfied!
    const two = d.readSlave(2, false, false);
    expect(two.kind).toBe("data");
    if (two.kind === "data") expect(dec.decode(two.bytes)).toBe("xy");

    // Case 3: VMIN=0, VTIME=2 -> blocks when empty until timerExpired, returns 0 bytes on timeout
    setRaw(0, 2);
    expect(d.readSlave(8, false, false)).toEqual({ kind: "would-block" });
    expect(d.readSlave(8, true, false)).toEqual({
      kind: "data",
      bytes: new Uint8Array(0),
      signals: [],
    });

    // Case 4: VMIN=4, VTIME=2 -> blocks with 2 bytes until timerExpired, then returns those 2 bytes
    setRaw(4, 2);
    d.writeMaster(enc.encode("pq"));
    expect(d.readSlave(8, false, false)).toEqual({ kind: "would-block" });
    const timed = d.readSlave(8, true, false);
    expect(timed.kind).toBe("data");
    if (timed.kind === "data") expect(dec.decode(timed.bytes)).toBe("pq");
  });

  test("TCFLSH selectors and hangup semantics on master/slave close", () => {
    const d = openDiscipline();
    const t = d.getTermios();
    t.lflag &= ~TermiosLFlag.ECHO;
    d.setTermiosNow(t);

    d.writeMaster(enc.encode("in\n"));
    d.writeSlave(enc.encode("out"));
    d.flush(TtyFlushSelector.TCIFLUSH);
    expect(d.fionreadBytes).toBe(0);
    expect(d.pendingOutputBytes).toBe(3);

    d.writeMaster(enc.encode("in2\n"));
    d.flush(TtyFlushSelector.TCOFLUSH);
    expect(d.pendingOutputBytes).toBe(0);
    expect(d.fionreadBytes).toBe(4);

    d.writeSlave(enc.encode("out2"));
    d.flush(TtyFlushSelector.TCIOFLUSH);
    expect(d.fionreadBytes).toBe(0);
    expect(d.pendingOutputBytes).toBe(0);

    // Master close -> slave drains remaining records, then returns EIO; slave writes -1 (EIO)
    d.writeMaster(enc.encode("last\n"));
    d.masterOpen = false;
    expect(d.slaveReadiness().hangup).toBe(true);
    const drained = d.readSlave(16);
    expect(drained.kind).toBe("data");
    if (drained.kind === "data") expect(dec.decode(drained.bytes)).toBe("last\n");
    expect(d.readSlave(16)).toEqual({ kind: "eio" });
    expect(d.writeSlave(enc.encode("x"))).toBe(-1);

    // Verify ingress cap is respected in raw mode
    const d2 = openDiscipline();
    const raw = d2.getTermios();
    raw.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO);
    d2.setTermiosNow(raw);
    d2.writeMaster(new Uint8Array(TTY_MASTER_INGRESS_CAP).fill(0x61));
    // Fill readable queue (64 KiB) + ingress (64 KiB) -> next write consumes 0
    d2.writeMaster(new Uint8Array(TTY_MASTER_INGRESS_CAP).fill(0x61));
    expect(d2.writeMaster(new Uint8Array(1024).fill(0x61)).consumed).toBe(0);
  });

  test("ICANON -> raw at full 4096 EOF-record cap and 64 KiB byte cap preserves edit bytes and order", () => {
    // Case A: 4096 EOF records + 1 edited byte -> switching to raw strips EOF records and keeps edited byte
    const d = openDiscipline();
    const t = d.getTermios();
    t.lflag &= ~TermiosLFlag.ECHO;
    d.setTermiosNow(t);
    const eofs = new Uint8Array(TTY_MAX_CANON_RECORDS).fill(0x04);
    expect(d.writeMaster(eofs).consumed).toBe(TTY_MAX_CANON_RECORDS);
    expect(d.readableCount).toBe(TTY_MAX_CANON_RECORDS);
    expect(d.writeMaster(enc.encode("Q")).consumed).toBe(1);

    const raw = d.getTermios();
    raw.lflag &= ~TermiosLFlag.ICANON;
    d.setTermiosNow(raw);
    const res = d.readSlave(16);
    expect(res.kind).toBe("data");
    if (res.kind === "data") expect(dec.decode(res.bytes)).toBe("Q");

    // Case B: 64 KiB readable byte cap full + edited byte + newer ingress -> strict FIFO order preserved
    const d2 = openDiscipline();
    const t2 = d2.getTermios();
    t2.lflag &= ~TermiosLFlag.ECHO;
    d2.setTermiosNow(t2);
    // Fill 64 KiB readable bytes with 16 x 4096-byte canonical lines
    const line = new Uint8Array(4096).fill(0x41);
    line[4095] = 0x0a;
    for (let i = 0; i < 16; i++) expect(d2.writeMaster(line).consumed).toBe(4096);
    expect(d2.fionreadBytes).toBe(65_536);
    // Edit byte "E" sits in canonLine; switch to raw while readableBytes === 65536
    expect(d2.writeMaster(enc.encode("E")).consumed).toBe(1);
    const raw2 = d2.getTermios();
    raw2.lflag &= ~TermiosLFlag.ICANON;
    d2.setTermiosNow(raw2);
    // Newer raw byte "N" arrives in masterIngress while canonLine "E" is waiting for byte credit
    expect(d2.writeMaster(enc.encode("N")).consumed).toBe(1);

    // Drain all 65536 'A'/\n bytes, then verify "E" arrives STRICTLY before "N"
    let drained = 0;
    while (drained < 65_536) {
      const r = d2.readSlave(4096);
      expect(r.kind).toBe("data");
      if (r.kind === "data") drained += r.bytes.byteLength;
    }
    const tail = d2.readSlave(16);
    expect(tail.kind).toBe("data");
    if (tail.kind === "data") expect(dec.decode(tail.bytes)).toBe("EN");
  });

  test("master POLLOUT requires an open slave and setWinsize detects pixel-only changes", () => {
    const d = new TtyDiscipline();
    // Never opened slave -> no hangup, but master writable requires an open slave
    expect(d.masterReadiness()).toMatchObject({ writable: false, hangup: false });

    // Open slave -> master becomes writable
    d.hadSlave = true;
    d.slaveHolds = 1;
    expect(d.masterReadiness()).toMatchObject({ writable: true, hangup: false });

    // Last slave closes -> master reports hangup and writable=false
    d.slaveHolds = 0;
    expect(d.masterReadiness()).toMatchObject({ writable: false, hangup: true });

    // Reopen slave -> clears hangup and restores writable=true
    d.slaveHolds = 1;
    expect(d.masterReadiness()).toMatchObject({ writable: true, hangup: false });

    // Pixel-only winsize change returns true
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 0, ypixel: 0 })).toBe(false);
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 800, ypixel: 0 })).toBe(true);
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 800, ypixel: 600 })).toBe(true);
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 800, ypixel: 600 })).toBe(false);
  });
});
