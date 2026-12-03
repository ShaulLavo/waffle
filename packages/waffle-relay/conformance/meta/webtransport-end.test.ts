// The WebTransport page client calls a transport EOF graceful only at a frame boundary, after both
// protocol FINs with every byte credited both ways. The real page client runs here against a
// scripted stand-in for the browser's WebTransport, so a server that ends the stream without its
// FIN, without returning credit, or partway through a frame fails every row that expects a graceful
// close.
import { expect, test } from "bun:test";
import { fillPayload } from "../support/payload.ts";
import { pageClient } from "../support/webtransport.ts";

const WINDOW = 65536;
type Ending = "graceful" | "no-fin" | "no-credit" | "truncated";

/** Reads exactly `n` bytes from a byte stream reader, keeping leftovers. */
function byteReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let buffer = new Uint8Array();
  return async (n: number): Promise<Uint8Array | undefined> => {
    while (buffer.length < n) {
      const next = await reader.read();
      if (next.done) return undefined;
      const joined = new Uint8Array(buffer.length + next.value.length);
      joined.set(buffer);
      joined.set(next.value, buffer.length);
      buffer = joined;
    }
    const out = buffer.slice(0, n);
    buffer = buffer.slice(n);
    return out;
  };
}

const u32 = (value: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
};

/** The relay side of one stream: accept the open, count DATA, then end as `ending` says. */
async function relay(
  up: ReadableStreamDefaultReader<Uint8Array>,
  down: WritableStreamDefaultWriter<Uint8Array>,
  ending: Ending,
) {
  const read = byteReader(up);
  const length = new DataView((await read(2))!.buffer).getUint16(0);
  await read(length);
  const reply = new TextEncoder().encode(JSON.stringify({ ok: true, window: WINDOW }));
  const header = new Uint8Array(2);
  new DataView(header.buffer).setUint16(0, reply.length);
  await down.write(header);
  await down.write(reply);
  let received = 0;
  for (;;) {
    const type = (await read(1))![0];
    if (type === 1) break;
    const value = new DataView((await read(4))!.buffer).getUint32(0);
    if (type === 0) {
      await read(value);
      received += value;
    }
  }
  if (ending !== "no-credit") await down.write(Uint8Array.of(2, ...u32(received)));
  if (ending !== "no-fin") await down.write(Uint8Array.of(1));
  // Full credit and FIN, then the stream ends two bytes into a CREDIT frame's length.
  if (ending === "truncated") await down.write(Uint8Array.of(2, 0, 0));
  await down.close();
}

type Bidirectional = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };

/** A fresh page client whose WebTransport hands out the streams `stream` makes. */
function pageWith(stream: () => Bidirectional) {
  class StandIn {
    readonly ready = Promise.resolve();
    readonly closed = new Promise(() => {});
    close() {}
    async createBidirectionalStream() {
      return stream();
    }
  }
  const page: { fillPayload: typeof fillPayload; relay?: any } = { fillPayload };
  new Function("window", "WebTransport", pageClient)(page, StandIn);
  return page.relay;
}

/** A page client whose WebTransport is a stand-in running `relay` for each stream. */
function client(ending: Ending) {
  return pageWith(() => {
    const up = new TransformStream<Uint8Array, Uint8Array>();
    const down = new TransformStream<Uint8Array, Uint8Array>();
    void relay(up.readable.getReader(), down.writable.getWriter(), ending);
    return { readable: down.readable, writable: up.writable };
  });
}

/**
 * A stream the server reset on arrival, as Chromium shows it when the reset beat the header
 * write: the write rejects with a generic abort and no code, and the readable side carries the
 * RESET_STREAM code when `code` is given.
 */
function resetOnArrival(code?: number): Bidirectional {
  const reset = Object.assign(
    new Error("reset"),
    code === undefined ? {} : { streamErrorCode: code },
  );
  return {
    readable: new ReadableStream({ start: (controller) => controller.error(reset) }),
    writable: new WritableStream({
      write() {
        throw new Error("NetworkError: The stream was aborted by the remote server");
      },
    }),
  };
}

const OPEN = {
  endpoint: "https://relay.invalid/",
  token: "t",
  host: "relay.conformance.test",
  port: 9000,
  discovered: { webtransport: { url: "https://relay.invalid/wt", certificateHashes: [] } },
};

async function end(ending: Ending): Promise<string> {
  const relay = client(ending);
  const opened = await relay.open({
    endpoint: "https://relay.invalid/",
    token: "t",
    host: "relay.conformance.test",
    port: 9000,
    discovered: { webtransport: { url: "https://relay.invalid/wt", certificateHashes: [] } },
  });
  expect(opened.ok).toBe(true);
  await relay.write(opened.id, 7, 1000);
  await relay.fin(opened.id);
  return (await relay.until(opened.id, "s.end", 5000)).end;
}

test("EOF after both FINs and full credit is graceful", async () => {
  expect(await end("graceful")).toBe("graceful");
});

test("EOF without the relay's FIN is not graceful", async () => {
  expect(await end("no-fin")).toBe("eof:no-peer-fin");
});

test("EOF before the relay returned credit is not graceful", async () => {
  expect(await end("no-credit")).toBe(`eof:send-credit ${WINDOW - 1000}/${WINDOW}`);
});

test("EOF partway through a frame is not graceful, even after FIN and full credit", async () => {
  expect(await end("truncated")).toBe("eof:mid-frame");
});

test("a limit open reads the reset code when its header write fails, not the write", async () => {
  expect(
    await pageWith(() => resetOnArrival(3)).open({ ...OPEN, resetOnWriteFailure: true }),
  ).toEqual({
    ok: false,
    code: "reset",
    error: "3",
  });
});

test("a failed header write without a reset code stays a write failure", async () => {
  expect(
    await pageWith(() => resetOnArrival()).open({ ...OPEN, resetOnWriteFailure: true }),
  ).toEqual({
    ok: false,
    code: "write",
    error: "Error: NetworkError: The stream was aborted by the remote server",
  });
});

test("an early-input open whose writes fail stays a write failure, not the row's reset", async () => {
  // g2.wt.early-input expects reset 2 after its delayed input. A reset on arrival that fails the
  // header write must not read as that outcome, since the delayed write never ran.
  const result = await pageWith(() => resetOnArrival(2)).open({
    ...OPEN,
    after: { ms: 10, bytes: [0, 0, 0, 0, 1, 7] },
  });
  expect(result).toEqual({
    ok: false,
    code: "write",
    error: "Error: NetworkError: The stream was aborted by the remote server",
  });
});
