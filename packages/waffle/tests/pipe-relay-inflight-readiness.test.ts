import { expect, test } from "bun:test";
import { PipeRealm, PipeStreams as Streams, plainRealm } from "./fixtures/pipe-interleave.ts";

const AGAIN = -6;

// Control word 4 counts bytes the relay took from a writer and has not delivered yet. A reader
// may drain a delivery the moment Ring.write publishes it, before the relay's next store. Its
// poll must then block for EOF, not report the drained bytes as readable a second time.
test("a reader that drains a relay delivery at once sees no phantom bytes, then hangup", () => {
  const page = new PipeRealm();
  const pipe = new page.pipes.PipeController({ relay: "manual" });
  const host = pipe.retain(1, "read");
  const writer = pipe.retain(4, "write");
  const reader = plainRealm.adopt(host.forProcess(2));
  const spare = plainRealm.adopt(host.forProcess(3));
  host.close();
  spare.close();
  expect(pipe.mode).toBe("relay");
  const streams = new Streams();
  expect(streams.write(writer, 0, 4)).toBe(4);
  expect(streams.take(reader, 4)).toBe(AGAIN);
  const control = writer.handle().buffer;
  const store = page.atomics.store;
  const observed: { taken: number; readable: boolean; nbytes: number | undefined }[] = [];
  // Run the reader just before each relay store to the in-flight word, including the one that
  // follows Ring.write publishing the delivery, and sample its readiness once it drains it.
  page.atomics.store = ((array: Int32Array, index: number, value: number) => {
    if (
      observed.length === 0 &&
      array.buffer === control &&
      array.byteOffset === 0 &&
      index === 4
    ) {
      const taken = streams.take(reader, 4);
      const state = reader.readiness();
      if (taken === 4) observed.push({ taken, readable: state.readable, nbytes: state.nbytes });
    }
    return Reflect.apply(store, Atomics, [array, index, value]);
  }) as typeof Atomics.store;
  try {
    pipe.pumpRelay();
  } finally {
    page.atomics.store = store;
  }
  expect(observed).toEqual([{ taken: 4, readable: false, nbytes: 0 }]);
  writer.close();
  pipe.pumpRelay();
  const state = reader.readiness();
  expect({ readable: state.readable, hangup: state.hangup }).toEqual({
    readable: true,
    hangup: true,
  });
});
