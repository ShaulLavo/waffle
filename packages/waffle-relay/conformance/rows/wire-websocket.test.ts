// Group 1, WebSocket carrier: the wire contract observed from outside the server.
import { expect } from "bun:test";
import { launch } from "../launcher.ts";
import { closeCodes } from "../contract.ts";
import { expectClean, row, within } from "../support/rows.ts";
import { PayloadCheck, newSeed, payload, payloadDigest } from "../support/payload.ts";
import { meteredTarget } from "../support/metered.ts";
import {
  digestAfterFin,
  echo,
  finFirst,
  push,
  resetAfterFirstByte,
  silent,
  sink,
  target,
} from "../support/targets.ts";
import { open, type WireStream } from "../support/websocket.ts";
import { denialLogMismatch } from "../support/logs.ts";

const HOST = "relay.conformance.test";

async function opened(result: Awaited<ReturnType<typeof open>>): Promise<WireStream> {
  if (!result.ok) throw new Error(`open failed: ${JSON.stringify(result)}`);
  return result.stream;
}

row(
  "g1.ws.upload-fin",
  "upload then FIN: target EOF with the trial's bytes and digest, both FINs, 1000",
  async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const seed = newSeed();
    const size = 3 * 1024 * 1024 + 17;
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    await stream.write(payload(seed, size));
    stream.fin();
    const closed = await stream.close();
    await destination.settled(1);
    const [accepted] = destination.accepted;
    expect({
      eof: accepted!.eof,
      reset: accepted!.reset,
      bytes: accepted!.bytes,
      digest: accepted!.digest,
    }).toEqual({
      eof: true,
      reset: false,
      bytes: size,
      digest: payloadDigest(seed, size),
    });
    expect({ code: closed.code, peerFin: stream.peerFin }).toEqual({
      code: closeCodes.graceful.websocket,
      peerFin: true,
    });
    await server.untilLog((logs) => logs.some((entry) => entry.event === "close"));
    const close = server.logs.find((entry) => entry.event === "close");
    expect(close).toMatchObject({ reason: "fin", receivedBytes: size, carrier: "websocket" });
    context.evidence("trial", { seed, size, code: closed.code });
    await expectClean(server, [destination]);
    expect((await server.stop()).code).toBe(0);
  },
);

row(
  "g1.ws.download-eof",
  "download to target EOF: every byte in order, peer FIN, 1000",
  async (context) => {
    const seed = newSeed();
    const size = 4 * 1024 * 1024 + 3;
    const destination = await target(push(seed, size));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    const check = new PayloadCheck(seed);
    stream.setReader((bytes) => check.push(bytes));
    await stream.until(() => stream.peerFin, 15_000, "peer FIN");
    stream.fin();
    const closed = await stream.close();
    expect({ received: check.received, mismatch: check.firstMismatch, code: closed.code }).toEqual({
      received: size,
      mismatch: -1,
      code: 1000,
    });
    expect(stream.maxUncredited).toBeLessThanOrEqual(stream.window);
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g1.ws.half-close-upload",
  "client FIN ends only the upload: the reply sent after FIN arrives, then 1000",
  async (context) => {
    const destination = await target(digestAfterFin);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const seed = newSeed();
    const size = 1024 * 1024 + 5;
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    const chunks: Uint8Array[] = [];
    stream.setReader((bytes) => chunks.push(bytes.slice()));
    await stream.write(payload(seed, size));
    stream.fin();
    const closed = await stream.close();
    expect(Buffer.concat(chunks).toString()).toBe(`${size} ${payloadDigest(seed, size)}\n`);
    expect(closed.code).toBe(1000);
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g1.ws.peer-fin-first",
  "target FIN first: client reads EOF, keeps writing, and the target receives it",
  async (context) => {
    const destination = await target(finFirst("bye\n"));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    const chunks: Uint8Array[] = [];
    stream.setReader((bytes) => chunks.push(bytes.slice()));
    await stream.until(() => stream.peerFin, 10_000, "peer FIN");
    await stream.write(new TextEncoder().encode("after-fin"));
    stream.fin();
    const closed = await stream.close();
    await destination.settled(1);
    expect({
      greeting: Buffer.concat(chunks).toString(),
      afterFin: destination.accepted[0]!.receivedAfterFin,
      eof: destination.accepted[0]!.eof,
      code: closed.code,
    }).toEqual({ greeting: "bye\n", afterFin: 9, eof: true, code: 1000 });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

for (const [clientWindow, serverWindow] of [
  [16384, 262144],
  [262144, 16384],
] as const)
  row(
    `g1.ws.asymmetric-${clientWindow}-${serverWindow}`,
    `asymmetric windows (client ${clientWindow}, server ${serverWindow}): each sender obeys the peer's window`,
    async (context) => {
      const destination = await target(echo);
      const server = await launch({
        destinations: [destination.destination(HOST)],
        limits: { windowBytes: serverWindow },
      });
      const stream = await opened(
        await open(server, { host: HOST, port: 9000 }, { window: clientWindow, credit: "manual" }),
      );
      context.carrier(stream.carrier);
      expect({ reply: stream.peerWindow }).toEqual({ reply: serverWindow });
      expect(stream.sendCredit).toBe(serverWindow);
      const seed = newSeed();
      const size = 1024 * 1024;
      const check = new PayloadCheck(seed);
      stream.setReader((bytes) => check.push(bytes));
      const writing = stream.write(payload(seed, size));
      // The server must stop at our window while we withhold credit.
      await stream.until(() => stream.received >= clientWindow, 10_000, "client window full");
      await Bun.sleep(200);
      expect(stream.received).toBe(clientWindow);
      expect(stream.maxUncredited).toBe(clientWindow);
      // Release in quarter windows until the echo completes.
      const pump = setInterval(() => stream.release(clientWindow), 1);
      try {
        await within(writing, 30_000, "upload");
        stream.fin();
        await stream.until(() => stream.peerFin, 30_000, "echo FIN");
      } finally {
        clearInterval(pump);
      }
      stream.release(Infinity);
      const closed = await stream.close();
      expect({
        received: check.received,
        mismatch: check.firstMismatch,
        code: closed.code,
      }).toEqual({
        received: size,
        mismatch: -1,
        code: 1000,
      });
      expect(stream.maxUncredited).toBeLessThanOrEqual(clientWindow);
      await expectClean(server, [destination]);
      await server.stop();
    },
  );

row(
  "g1.ws.fin-outstanding-credit",
  "FIN while the peer holds unreturned credit: close waits for it, then 1000",
  async (context) => {
    const seed = newSeed();
    const size = 200_000;
    const destination = await target(push(seed, size));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(
      await open(server, { host: HOST, port: 9000 }, { credit: "manual" }),
    );
    context.carrier(stream.carrier);
    stream.fin();
    await stream.until(
      () => stream.peerFin && stream.received === size,
      10_000,
      "download and peer FIN",
    );
    // Both FINs are sent but our credit for the download is outstanding: no graceful close yet.
    await Bun.sleep(300);
    expect(stream.isOpen).toBe(true);
    stream.release(Infinity);
    const closed = await stream.close();
    expect(closed.code).toBe(1000);
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g1.ws.credit-after-fin",
  "credit remains valid after local FIN: a slow reverse transfer completes",
  async (context) => {
    const seed = newSeed();
    const size = 2 * 1024 * 1024;
    const destination = await target(push(seed, size));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(
      await open(server, { host: HOST, port: 9000 }, { credit: "manual", window: 16384 }),
    );
    context.carrier(stream.carrier);
    const check = new PayloadCheck(seed);
    stream.setReader((bytes) => check.push(bytes));
    stream.fin();
    while (!stream.peerFin || stream.released < stream.received) {
      await stream.until(
        () => stream.received > stream.released || stream.peerFin,
        10_000,
        "reverse data",
      );
      stream.release(4096);
    }
    const closed = await stream.close();
    expect({ received: check.received, mismatch: check.firstMismatch, code: closed.code }).toEqual({
      received: size,
      mismatch: -1,
      code: 1000,
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g1.ws.slow-full-duplex",
  "slow full duplex: both directions move under small windows with digests intact",
  async (context) => {
    const destination = await target(echo);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { windowBytes: 16384 },
    });
    const stream = await opened(
      await open(server, { host: HOST, port: 9000 }, { window: 16384, credit: "manual" }),
    );
    context.carrier(stream.carrier);
    const seed = newSeed();
    const size = 512 * 1024;
    const check = new PayloadCheck(seed);
    stream.setReader((bytes) => check.push(bytes));
    const writing = stream.write(payload(seed, size));
    const reader = (async () => {
      while (check.received < size) {
        await stream.until(() => stream.received > stream.released, 10_000, "echo data");
        await Bun.sleep(1);
        stream.release(2048);
      }
    })();
    await within(Promise.all([writing, reader]), 60_000, "duplex transfer");
    stream.fin();
    await stream.until(() => stream.peerFin, 10_000, "echo FIN");
    stream.release(Infinity);
    const closed = await stream.close();
    expect({ received: check.received, mismatch: check.firstMismatch, code: closed.code }).toEqual({
      received: size,
      mismatch: -1,
      code: 1000,
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
  90_000,
);

row(
  "g1.ws.target-reset",
  "target reset after open: 4001, close event with resetCode, target torn down",
  async (context) => {
    const destination = await target(resetAfterFirstByte);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    await stream.write(Uint8Array.of(1, 2, 3));
    const closed = await stream.close();
    expect(closed.code).toBe(closeCodes.targetReset.websocket);
    await server.untilLog((logs) => logs.some((entry) => entry.event === "close"));
    expect(server.logs.find((entry) => entry.event === "close")).toMatchObject({
      reason: "target-reset",
      resetCode: 1,
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g1.ws.idle-expiry",
  "configured idle expiry: 4002 after the idle limit, admission released",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { idleTimeoutMs: 300 },
    });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    const started = performance.now();
    const closed = await stream.close();
    const elapsed = closed.at - started;
    expect(closed.code).toBe(closeCodes.idle.websocket);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    context.evidence("idleMs", Math.round(elapsed));
    await server.untilLog((logs) => logs.some((entry) => entry.event === "close"));
    expect(server.logs.find((entry) => entry.event === "close")).toMatchObject({
      reason: "idle-timeout",
      resetCode: 2,
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g1.ws.sigterm",
  "SIGTERM: live streams close 4004, the process exits 0 and releases its ports",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const streams = await Promise.all(
      Array.from({ length: 3 }, async () => opened(await open(server, { host: HOST, port: 9000 }))),
    );
    for (const stream of streams) context.carrier(stream.carrier);
    const status = await server.stop("SIGTERM");
    const codes = await Promise.all(streams.map(async (stream) => (await stream.close()).code));
    expect({ codes, exit: status.code }).toEqual({ codes: [4004, 4004, 4004], exit: 0 });
    await destination.settled(3);
    expect(destination.accepted.every((entry) => entry.closed)).toBe(true);
  },
);

row(
  "g1.ws.carrier-loss",
  "abrupt client loss (TCP closed, no close frame): target torn down, admission released, logged as carrier-loss",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    await destination.waitAccepted(1);
    await server.until((value) => value.activeStreams === 1, 5000, "stream admitted");
    // Destroys the TCP socket without a WebSocket close frame.
    stream.terminate();
    await expectClean(server, [destination]);
    await server.untilLog((logs) => logs.some((entry) => entry.event === "close"));
    expect(server.logs.filter((entry) => entry.event === "close")).toEqual([
      expect.objectContaining({ reason: "carrier-loss", carrier: "websocket" }),
    ]);
    await server.stop();
  },
);

for (const [label, message] of [
  ["unknown-type", Uint8Array.of(9)],
  ["zero-credit", Uint8Array.of(2, 0, 0, 0, 0)],
  ["empty-data", Uint8Array.of(0)],
  ["excess-credit", Uint8Array.of(2, 0x7f, 0xff, 0xff, 0xff)],
  ["fin-with-payload", Uint8Array.of(1, 0)],
  ["short-credit", Uint8Array.of(2, 0, 1)],
  ["text-after-open", "hello"],
] as const)
  row(
    `g1.ws.violation-${label}`,
    `protocol violation after open (${label}): 1008, target torn down`,
    async (context) => {
      const destination = await target(silent);
      const server = await launch({ destinations: [destination.destination(HOST)] });
      const stream = await opened(await open(server, { host: HOST, port: 9000 }));
      context.carrier(stream.carrier);
      stream.raw(message);
      expect((await stream.close()).code).toBe(closeCodes.protocol.websocket);
      await expectClean(server, [destination]);
      await server.stop();
    },
  );

row("g1.ws.violation-duplicate-fin", "duplicate FIN: 1008", async (context) => {
  const destination = await target(silent);
  const server = await launch({ destinations: [destination.destination(HOST)] });
  const stream = await opened(await open(server, { host: HOST, port: 9000 }));
  context.carrier(stream.carrier);
  stream.fin();
  stream.raw(Uint8Array.of(1));
  expect((await stream.close()).code).toBe(1008);
  await expectClean(server, [destination]);
  await server.stop();
});

row("g1.ws.violation-data-after-fin", "DATA after FIN: 1008", async (context) => {
  const destination = await target(silent);
  const server = await launch({ destinations: [destination.destination(HOST)] });
  const stream = await opened(await open(server, { host: HOST, port: 9000 }));
  context.carrier(stream.carrier);
  stream.fin();
  stream.raw(Uint8Array.of(0, 42));
  expect((await stream.close()).code).toBe(1008);
  await expectClean(server, [destination]);
  await server.stop();
});

row(
  "g1.ws.violation-credit-overrun",
  "DATA beyond the server's window: 1008, live neighbour unaffected",
  async (context) => {
    const destination = await target(silent);
    const healthy = await target(echo);
    const server = await launch({
      destinations: [destination.destination(HOST), healthy.destination(HOST, 9001)],
      limits: { windowBytes: 16384 },
    });
    const live = await opened(await open(server, { host: HOST, port: 9001 }));
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    const chunks: Uint8Array[] = [];
    live.setReader((bytes) => chunks.push(bytes.slice()));
    await live.write(new TextEncoder().encode("before|"));
    // One well-formed 20 KiB DATA frame against 16 KiB of credit. A single frame cannot race
    // credit the server returns after draining an earlier one.
    stream.raw(Buffer.concat([Buffer.of(0), Buffer.alloc(20480)]));
    expect((await stream.close()).code).toBe(1008);
    await live.write(new TextEncoder().encode("after"));
    live.fin();
    const closed = await live.close();
    expect({ echoed: Buffer.concat(chunks).toString(), code: closed.code }).toEqual({
      echoed: "before|after",
      code: 1000,
    });
    await expectClean(server, [destination, healthy]);
    await server.stop();
  },
);

row(
  "g1.ws.peer-fin-credit-flush",
  "S0: on the client's FIN the server credits every consumed byte at once",
  async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    // 100 bytes stay far below the quarter-window coalescing threshold.
    await stream.write(payload(newSeed(), 100));
    expect(stream.sendCredit).toBe(stream.peerWindow - 100);
    stream.fin();
    await stream.until(
      () => stream.sendCredit === stream.peerWindow,
      5000,
      "peer-FIN credit flush",
    );
    expect((await stream.close()).code).toBe(1000);
    await expectClean(server, [destination]);
    expect(destination.accepted[0]!.bytes).toBe(100);
    await server.stop();
  },
);

row(
  "g1.ws.peer-fin-credit-flush-queued",
  "S0: credit crosses the quarter window before FIN; the sub-threshold rest flushes only after the queue behind FIN drains",
  async (context) => {
    const hold = await meteredTarget();
    const server = await launch({ destinations: [hold.destination(HOST)] });
    const stream = await opened(await open(server, { host: HOST, port: 9000 }));
    context.carrier(stream.carrier);
    const seed = newSeed();
    const window = stream.peerWindow;
    const threshold = Math.ceil(window / 4);
    const step = 65536;
    let sent = 0;
    let released = 0;
    const send = async (bytes: number) => {
      await stream.write(payload(seed, bytes, sent));
      sent += bytes;
    };
    const release = async (bytes: number) => {
      // A write can hold credit after the target has read some of it. Limit each read
      // to the payload actually left at this target, independent of the relay's ledger.
      const unread = Math.min(bytes, sent - released);
      if (unread === 0) return;
      await hold.release(unread);
      released += unread;
    };
    // The relay's upload state once nothing is in flight: bytes queued for the target, credit it
    // has handed over (all of it received here), and consumed bytes it still withholds.
    const settle = async () => {
      const end = performance.now() + 10_000;
      let last = "";
      for (;;) {
        const flows = (await server.diagnostics()).flows;
        const queued = flows.reduce((sum, flow) => sum + flow.toTargetBytes, 0);
        const credited = flows.reduce((sum, flow) => sum + flow.creditHandedToCarrier, 0);
        const received = stream.creditFrames.reduce((sum, frame) => sum + frame.bytes, 0);
        const now = JSON.stringify([queued, credited, received]);
        if (now === last && credited === received) {
          return { queued, credited, pending: sent - queued - credited };
        }
        if (performance.now() > end) throw new Error(`relay state did not settle: ${now}`);
        last = now;
        await Bun.sleep(20);
      }
    };
    // 1. Fill: the target reads nothing until the client's whole window is outstanding.
    let state = await settle();
    while (stream.sendCredit > 0 || sent - state.credited !== window) {
      const bytes = Math.min(stream.sendCredit, step);
      if (bytes > 0) await send(bytes);
      else await release(1);
      state = await settle();
    }
    // 2. The target drains the queue and frees room, so each small message the client sends next
    // is consumed whole; if one is not, the target reads again before the next. The withheld
    // credit climbs in 8 KiB steps and must be handed over as soon as it reaches the quarter
    // window, never held past it.
    while (state.queued > 0) {
      await release(window);
      state = await settle();
    }
    const before = stream.creditFrames.length;
    const small = 8192;
    while (stream.creditFrames.length === before) {
      expect(state.pending).toBeLessThan(threshold);
      if (state.queued > 0) await release(window);
      else await send(small);
      state = await settle();
    }
    const crossing = stream.creditFrames[before]!.bytes;
    // 3. Fill the socket buffers between the relay and the target again. Then let the target
    // read in small steps until a small queue is left behind the coming FIN, with the withheld
    // credit plus the queue under the threshold, so nothing but the peer-FIN flush can credit the
    // rest once it drains. The margin covers one in-flight message.
    //
    // The queue must also outlast the FIN, and a quiet ledger does not prove that: the relay's
    // kernel still sends into any window the paused target advertised, and holds back one
    // smaller than a segment until its probe timer, a retransmission timeout later. So the FIN
    // also waits for the target's window to close. From then on no byte can leave the relay
    // until the target reads, whatever its socket buffers hold. The ACK that announced the closed
    // window is the last one the relay's target socket receives before the target reads again,
    // so it is the last event on that connection that can change the relay's queue (by freeing
    // send-buffer space). The WebSocket ping barrier cannot show the relay handled it: a ping only
    // orders frames on the carrier. The ledger is read after the window check, through `settle()`,
    // which takes it once two readings 20 ms apart agree, the same idle test as every step here.
    while (state.queued === 0) {
      while (stream.sendCredit > 0) await send(Math.min(stream.sendCredit, step));
      state = await settle();
    }
    const margin = 16384;
    const overLimit = () => state.pending + state.queued >= threshold - margin;
    for (;;) {
      const window = hold.openWindow();
      state = await settle();
      if (state.queued > 0 && !overLimit() && window === 0) break;
      // A queue under the limit with the window still open needs no step: the relay's kernel
      // fills the window, or the target's delayed ACK closes it.
      if (state.queued > 0 && overLimit()) await release(4096);
      else if (state.queued === 0) await send(Math.min(stream.sendCredit, small));
    }
    const atFin = { ...state, frames: stream.creditFrames.length };
    context.evidence("crossingCredit", crossing);
    context.evidence("atFin", { queued: atFin.queued, pending: atFin.pending, sent });
    expect(crossing).toBeGreaterThanOrEqual(threshold);
    expect(crossing).toBeLessThan(threshold + small);
    // 4. FIN behind the queue. The target stays paused with its window closed until the relay has
    // read the FIN, so the queue is still there when the FIN lands and no credit moves. Then the
    // target drains it: one sub-threshold flush of everything withheld, before the close.
    stream.fin();
    await stream.barrier();
    const finRead = await settle();
    context.evidence("finRead", { queued: finRead.queued, pending: finRead.pending });
    expect(finRead.queued).toBeGreaterThan(0);
    expect(finRead.pending + finRead.queued).toBeLessThan(threshold);
    expect(stream.creditFrames.length).toBe(atFin.frames);
    hold.resume();
    await stream.until(
      () => stream.sendCredit === window,
      10_000,
      "peer-FIN credit flush after the queue drains",
    );
    const closed = await stream.close();
    expect(closed.code).toBe(1000);
    const flushed = stream.creditFrames.slice(atFin.frames);
    context.evidence(
      "afterFin",
      flushed.map((frame) => frame.bytes),
    );
    expect(flushed.map((frame) => frame.bytes)).toEqual([atFin.pending + atFin.queued]);
    expect(flushed[0]!.at).toBeLessThan(closed.at);
    expect(await hold.received()).toEqual({ bytes: sent, digest: payloadDigest(seed, sent) });
    await expectClean(server);
    await server.stop();
    await hold.close();
  },
  60_000,
);

row(
  "g1.ws.drain-expiry",
  "S0: both FINs with credit withheld: the drain deadline closes as a relay limit",
  async (context) => {
    const destination = await target(digestAfterFin);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const stream = await opened(
      await open(server, { host: HOST, port: 9000 }, { credit: "manual" }),
    );
    context.carrier(stream.carrier);
    await stream.write(new TextEncoder().encode("abc"));
    stream.fin();
    await stream.until(() => stream.peerFin, 5000, "peer FIN");
    const finAt = performance.now();
    const closed = await stream.close(10_000);
    context.evidence("closeAfterPeerFinMs", Math.round(closed.at - finAt));
    expect(closed.at - finAt).toBeGreaterThan(4000);
    await server.untilLog((logs) => logs.some((entry) => entry.event === "close"));
    const close = server.logs.find((entry) => entry.event === "close");
    const observed = {
      code: closed.code,
      reason: close && "reason" in close ? close.reason : undefined,
    };
    expect(observed).toEqual({ code: 4003, reason: "drain-expired" });
    await expectClean(server, [destination]);
    await server.stop();
  },
  30_000,
);

for (const [label, configure] of [
  ["destination-denied", () => ({ host: "other.conformance.test", port: 9000 })],
  ["target-refused", () => ({ host: HOST, port: 9000 })],
] as const)
  row(
    `g1.ws.denial-log-${label}`,
    `${label}: one distinct denial event, never a close event`,
    async (context) => {
      const refused = await (await import("../support/targets.ts")).refusedPort();
      const server = await launch({
        destinations: [{ host: HOST, port: 9000, connect: { host: "127.0.0.1", port: refused } }],
      });
      const result = await open(server, configure());
      context.carrier("websocket");
      expect(result.ok ? "open" : result.code).toBe(label);
      await expectClean(server);
      await server.untilLog((logs) => logs.length > 0);
      // The complete log, read once the server stopped and its output drained. Recorded TypeScript
      // result: one close event with reason carrier-loss and reset code 1.
      await server.stop();
      expect(denialLogMismatch(server.logs, label)).toBeUndefined();
    },
  );
