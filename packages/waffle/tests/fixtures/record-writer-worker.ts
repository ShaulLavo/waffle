import { publishOnce, readRecord } from "../owner-record.ts";

/**
 * A thread in a race over a run of empty shared records. Two writers and a reader meet at a
 * per-record barrier. Then both writers publish at once; `won` gets 1 where this writer's text
 * won. The reader, already watching, notes in `glimpses` whether the whole text of one writer
 * was there the moment the record's length appeared (1) or not (2).
 */
declare const self: Worker;

interface Writer {
  readonly records: SharedArrayBuffer[];
  readonly arrivals: SharedArrayBuffer;
  readonly won: SharedArrayBuffer;
  readonly text: string;
}

interface Reader {
  readonly records: SharedArrayBuffer[];
  readonly arrivals: SharedArrayBuffer;
  readonly texts: string[];
  readonly glimpses: SharedArrayBuffer;
}

self.onmessage = (event: MessageEvent) => {
  const race = event.data as Writer | Reader;
  if ("glimpses" in race) read(race);
  else write(race);
  self.postMessage("done");
};

function write({ records, arrivals, won, text }: Writer): void {
  const arrived = new Int32Array(arrivals);
  const results = new Int32Array(won);
  records.forEach((record, index) => {
    Atomics.add(arrived, index, 1);
    while (Atomics.load(arrived, index) < 3);
    if (publishOnce(record, text)) results[index] = 1;
  });
}

function read({ records, arrivals, texts, glimpses }: Reader): void {
  const arrived = new Int32Array(arrivals);
  const seen = new Int32Array(glimpses);
  records.forEach((record, index) => {
    Atomics.add(arrived, index, 1);
    let text = readRecord(record);
    while (text === undefined) text = readRecord(record);
    seen[index] = texts.includes(text) ? 1 : 2;
  });
}
