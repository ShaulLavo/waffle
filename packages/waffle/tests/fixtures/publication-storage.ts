import type { PersistedIndex } from "../../fs/storage/storage";
import { storedTimes } from "../../testing/fixtures/file-times";

export function coldPublicationRoot(): PersistedIndex {
  return {
    version: 1,
    generation: 1,
    root: 100,
    nodes: [
      { ino: 100, kind: "dir", mode: 0o700, size: 0, ...storedTimes(1), children: [["file", 101]] },
      { ino: 101, kind: "file", mode: 0o600, size: 3, ...storedTimes(1), data: "fixture-payload" },
    ],
  };
}

/** These stores never collect immutable payloads, so their map itself owns retention. */
export function fixturePayloadHooks(payloads: ReadonlyMap<string, Uint8Array>) {
  return {
    async readRange(key: string, range: { offset: number; length: number; signal?: AbortSignal }) {
      range.signal?.throwIfAborted();
      const bytes = payloads.get(key);
      if (!bytes) throw new Error("missing fixture payload");
      return bytes.slice(range.offset, range.offset + range.length);
    },
    retainPayload(key: string, size: number) {
      if (payloads.get(key)?.byteLength !== size) throw new Error("missing fixture payload");
      return { release() {} };
    },
    checkPayload(key: string, size: number) {
      if (payloads.get(key)?.byteLength !== size) throw new Error("missing fixture payload");
    },
  };
}
