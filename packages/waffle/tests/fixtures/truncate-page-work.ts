import type { SharedFilesystemState } from "../../fs/shared";
import { DATA_PAGE_BYTES as PAGE } from "../../fs/storage/storage-geometry";

export function measureTruncatePages(shared: SharedFilesystemState) {
  const counts = { reserved: 0, copied: 0 };
  const backing: unknown = Reflect.get(shared, "backing");
  if (typeof backing !== "object" || !backing) throw new Error("shared page backing missing");
  const reserve = Reflect.get(backing, "reserveVersionPage");
  if (typeof reserve !== "function") throw new Error("version page reservation missing");
  const set = Uint8Array.prototype.set;
  Reflect.set(backing, "reserveVersionPage", function (this: object, slot: number) {
    const physical = Reflect.apply(reserve, this, [slot]);
    counts.reserved++;
    return physical;
  });
  Uint8Array.prototype.set = function (source, offset) {
    if (
      this.byteLength === PAGE &&
      this.buffer instanceof SharedArrayBuffer &&
      source instanceof Uint8Array &&
      source.byteLength === PAGE &&
      source.buffer instanceof SharedArrayBuffer
    )
      counts.copied++;
    return set.call(this, source, offset);
  };
  return {
    counts,
    restore() {
      Reflect.set(backing, "reserveVersionPage", reserve);
      Uint8Array.prototype.set = set;
    },
  };
}
