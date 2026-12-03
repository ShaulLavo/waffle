// Worker thread: SHA-256 per connection of the bytes a bench endpoint received, off its receive
// loop. The endpoint transfers each chunk's buffer; `end` answers with that connection's digest.
import { createHash, type Hash } from "node:crypto";

export type HasherMessage =
  | { readonly id: number; readonly buffer: ArrayBuffer; readonly offset: number }
  | { readonly id: number; readonly end: true };

declare const self: Worker;
const hashes = new Map<number, Hash>();
self.onmessage = (event: MessageEvent<HasherMessage>) => {
  const message = event.data;
  const hash = hashes.get(message.id) ?? createHash("sha256");
  hashes.set(message.id, hash);
  if (!("end" in message)) {
    hash.update(new Uint8Array(message.buffer, message.offset));
    return;
  }
  hashes.delete(message.id);
  self.postMessage({ id: message.id, digest: hash.digest("hex") });
};
