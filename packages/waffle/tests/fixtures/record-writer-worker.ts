import { publishOnce } from "../owner-record.ts";

/**
 * One of two threads racing to publish into each of a run of empty shared records. Both meet
 * at a per-record barrier, then publish at once; `won` gets 1 where this thread's text won.
 */
declare const self: Worker;

interface RecordRace {
  readonly records: SharedArrayBuffer[];
  readonly arrivals: SharedArrayBuffer;
  readonly won: SharedArrayBuffer;
  readonly text: string;
}

self.onmessage = (event: MessageEvent) => {
  const { records, arrivals, won, text } = event.data as RecordRace;
  const arrived = new Int32Array(arrivals);
  const results = new Int32Array(won);
  records.forEach((record, index) => {
    Atomics.add(arrived, index, 1);
    while (Atomics.load(arrived, index) < 2);
    if (publishOnce(record, text)) results[index] = 1;
  });
  self.postMessage("done");
};
