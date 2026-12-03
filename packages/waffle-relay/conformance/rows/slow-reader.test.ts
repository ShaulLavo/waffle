// Group 6 and gate A4 on the WebSocket carrier: the relay reads from the target only with credit.
// The client withholds credit (a paused consumer), a barrier confirms the window is full, and every
// later release of K bytes may admit at most K bytes of new target progress.
import { expect } from "bun:test";
import { launch } from "../launcher.ts";
import type { FlowDiagnostics } from "../contract.ts";
import { expectClean, row } from "../support/rows.ts";
import { PayloadCheck, newSeed } from "../support/payload.ts";
import { push, target } from "../support/targets.ts";
import { open } from "../support/websocket.ts";

const HOST = "relay.conformance.test";
const WINDOW = 262144;
const STEP = 65536;

/** Cumulative target bytes read. A server that cannot count reads is bounded by what it handed plus holds. */
function targetRead(flow: FlowDiagnostics): number {
  return flow.targetReadBytes ?? flow.payloadHandedToCarrier + flow.serverBufferedBytes;
}

row(
  "g6.ws.paused-credit",
  "paused consumer: target reads minus released bytes stay within the window",
  async (context) => {
    const seed = newSeed();
    const size = 16 * 1024 * 1024;
    const destination = await target(push(seed, size));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const result = await open(
      server,
      { host: HOST, port: 9000 },
      { window: WINDOW, credit: "manual" },
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    const stream = result.stream;
    context.carrier(stream.carrier);
    const check = new PayloadCheck(seed);
    stream.setReader((bytes) => check.push(bytes));
    // A read-ahead allowance applies only under the recorded TypeScript divergence.
    const allowance = context.divergence ? STEP : 0;
    const flow = async () => {
      const [value] = (await server.diagnostics()).flows;
      if (!value) throw new Error("flow missing from diagnostics");
      if (!context.divergence) expect(value.targetReadBytes).not.toBeNull();
      return value;
    };

    // Barrier 1: the window is full and nothing more arrives.
    await stream.until(() => stream.received >= WINDOW, 10_000, "window full");
    await Bun.sleep(300);
    const full = await flow();
    expect(stream.received).toBe(WINDOW);
    expect(stream.maxUncredited).toBe(WINDOW);
    expect(targetRead(full) - stream.released).toBeLessThanOrEqual(WINDOW + allowance);
    expect(full.creditApplied).toBe(stream.creditHanded);
    // While paused, the relay stops reading from the target.
    await Bun.sleep(300);
    const still = await flow();
    expect(targetRead(still)).toBe(targetRead(full));
    const samples: object[] = [
      {
        barrier: 0,
        released: stream.released,
        targetRead: targetRead(full),
        buffered: full.serverBufferedBytes,
      },
    ];

    // Barriers 2..5: release K bytes, then at most K bytes of new target progress.
    let previous = targetRead(still);
    for (let step = 1; step <= 4; step++) {
      stream.release(STEP);
      await stream.until(() => stream.received >= WINDOW + step * STEP, 10_000, `release ${step}`);
      await Bun.sleep(200);
      const after = await flow();
      expect(stream.received).toBe(WINDOW + step * STEP);
      expect(targetRead(after) - previous).toBeLessThanOrEqual(STEP + allowance);
      expect(targetRead(after) - stream.released).toBeLessThanOrEqual(WINDOW + allowance);
      // Credit counts only released bytes: credit returned on receipt would exceed it.
      expect(after.creditApplied).toBe(stream.creditHanded);
      expect(stream.creditHanded).toBe(stream.released);
      samples.push({
        barrier: step,
        released: stream.released,
        targetRead: targetRead(after),
        buffered: after.serverBufferedBytes,
      });
      previous = targetRead(after);
    }
    context.evidence("barriers", samples);

    // Resume: every byte arrives in order.
    stream.resume();
    await stream.until(() => stream.peerFin, 30_000, "download complete");
    stream.fin();
    const closed = await stream.close();
    expect({ received: check.received, mismatch: check.firstMismatch, code: closed.code }).toEqual({
      received: size,
      mismatch: -1,
      code: 1000,
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
  60_000,
);
