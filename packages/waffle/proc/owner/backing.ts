import { isSharedArrayBuffer, wasmMemoryBuffer } from "../intrinsics.ts";

export interface OwnerSpawnSource {
  readonly id: number;
  readonly image?: number;
}

export interface ForwardedSpawnBacking {
  readonly source: OwnerSpawnSource;
  readonly aliases: readonly { readonly index: number; readonly buffer: SharedArrayBuffer }[];
}

/** Shared backing reachable through the structured-clone request and launch records. */
export function sharedSpawnBacking(value: unknown): Set<SharedArrayBuffer> {
  const buffers = new Set<SharedArrayBuffer>();
  const seen = new Set<object>();
  function visit(item: unknown): void {
    if (typeof item !== "object" || !item || seen.has(item)) return;
    seen.add(item);
    if (isSharedArrayBuffer(item)) {
      buffers.add(item);
      return;
    }
    if (ArrayBuffer.isView(item)) return visit(item.buffer);
    if (item instanceof WebAssembly.Memory) return visit(wasmMemoryBuffer(item));
    if (item instanceof Error) {
      visit(item.cause);
      if (item instanceof AggregateError) visit(item.errors);
    }
    if (item instanceof Map) {
      for (const [key, value] of item) {
        visit(key);
        visit(value);
      }
      return;
    }
    if (item instanceof Set) {
      for (const value of item) visit(value);
      return;
    }
    for (const value of Object.values(item)) visit(value);
  }
  visit(value);
  return buffers;
}
