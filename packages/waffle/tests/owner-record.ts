/**
 * Text in a shared record: an Int32 byte length, then UTF-8, with the length published last.
 * No imports, so the owner thread's bootstrap can report a failure to load anything else.
 */
export function writeRecord(record: SharedArrayBuffer, text: string): void {
  const bytes = new TextEncoder().encode(text).slice(0, record.byteLength - 4);
  new Uint8Array(record, 4).set(bytes);
  Atomics.store(new Int32Array(record, 0, 1), 0, bytes.length);
}

export function readRecord(record: SharedArrayBuffer): string | undefined {
  const length = Atomics.load(new Int32Array(record, 0, 1), 0);
  if (!length) return undefined;
  return new TextDecoder().decode(new Uint8Array(record, 4, length).slice());
}

/** The first failure is the cause; later ones follow from it. */
export function publishOnce(record: SharedArrayBuffer, text: string): void {
  if (!readRecord(record)) writeRecord(record, text);
}

/** Readiness cell states, Int32 word 0 of the `ready` buffer. */
export const OWNER_START = Object.freeze({ PENDING: 0, READY: 1, FAILED: -1 });

/** Record a failure, then mark the start failed and wake whoever waits on it. */
export function failStart(ready: SharedArrayBuffer, diagnostic: SharedArrayBuffer, text: string) {
  publishOnce(diagnostic, text);
  const cell = new Int32Array(ready);
  Atomics.store(cell, 0, OWNER_START.FAILED);
  Atomics.notify(cell, 0);
}

export function describeFailure(error: unknown): string {
  if (error instanceof Error) return `uncaught owner error: ${error.stack ?? error.message}`;
  return `uncaught owner error: ${String(error)}`;
}
