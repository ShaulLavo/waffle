import { atomicsLoad, dataViewSetUint32 } from "../../proc/intrinsics.js";
import { SurfaceInfoCell } from "./protocol.js";
import { EAGAIN } from "../../core/control/errno.js";

export function readSurfaceInfo(info: Int32Array, output: DataView): number {
  for (let attempt = 0; attempt < 16; attempt++) {
    const version = atomicsLoad(info, SurfaceInfoCell.version);
    if (version & 1) continue;
    const width = atomicsLoad(info, SurfaceInfoCell.width),
      height = atomicsLoad(info, SurfaceInfoCell.height);
    const scale = atomicsLoad(info, SurfaceInfoCell.scale),
      flags = atomicsLoad(info, SurfaceInfoCell.flags);
    if (version !== atomicsLoad(info, SurfaceInfoCell.version)) continue;
    dataViewSetUint32(output, 0, width, true);
    dataViewSetUint32(output, 4, height, true);
    dataViewSetUint32(output, 8, scale, true);
    dataViewSetUint32(output, 12, flags, true);
    return 0;
  }
  return -EAGAIN;
}
