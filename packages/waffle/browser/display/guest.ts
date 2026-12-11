import { GPU_ERRNO, GrantRevocation, type GraphicsConnection } from "./protocol.js";
import { readSurfaceInfo } from "./surface-info.js";
import { EBADF } from "../../core/control/errno.js";
import {
  atomicsLoad,
  DataViewConstructor,
  dataViewSetUint32,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
} from "../../proc/intrinsics.js";

const integer = Number.isInteger;
export function guestSpan(
  memory: () => WebAssembly.Memory,
  ptr: number,
  length: number,
): Uint8Array {
  const target = memory();
  if (!integer(ptr) || !integer(length)) throw new RangeError("Invalid guest span");
  ptr >>>= 0;
  length >>>= 0;
  const size = wasmMemoryByteLength(target);
  if (ptr > size || length > size - ptr) throw new RangeError("Guest span outside memory");
  return new Uint8ArrayConstructor(wasmMemoryBuffer(target), ptr, length);
}
export function guestOutput(
  memory: () => WebAssembly.Memory,
  ptr: number,
  length: number,
): DataView {
  guestSpan(memory, ptr, length);
  return new DataViewConstructor(wasmMemoryBuffer(memory()), ptr >>> 0, length >>> 0);
}
export function createDisplayImports(
  connection: GraphicsConnection,
  memory: () => WebAssembly.Memory,
  live: () => void,
) {
  const surfaces = connection.surfaces;
  const revocation = new Int32ArrayConstructor(connection.revocation);
  return {
    surfaces(ptr: number, capacity: number): number {
      live();
      if (atomicsLoad(revocation, GrantRevocation.flag)) return GPU_ERRNO.terminal;
      try {
        const output = guestOutput(memory, ptr, capacity >>> 0);
        if (capacity >>> 0 >= surfaces.length * 4)
          for (let index = 0; index < surfaces.length; index++)
            dataViewSetUint32(output, index * 4, surfaces[index]!.id, true);
        return surfaces.length;
      } catch {
        return GPU_ERRNO.invalid;
      }
    },
    surface_info(id: number, ptr: number): number {
      live();
      if (atomicsLoad(revocation, GrantRevocation.flag)) return GPU_ERRNO.terminal;
      try {
        const output = guestOutput(memory, ptr, 16);
        for (let index = 0; index < surfaces.length; index++) {
          if (surfaces[index]!.id !== id) continue;
          return readSurfaceInfo(new Int32ArrayConstructor(surfaces[index]!.info), output);
        }
        return -EBADF;
      } catch {
        return GPU_ERRNO.invalid;
      }
    },
  };
}
