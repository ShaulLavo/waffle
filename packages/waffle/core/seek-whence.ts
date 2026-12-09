import { objectFreeze } from "../proc/intrinsics/core.js";

/**
 * Where a seek or a byte-range lock measures its offset from. Frozen with the captured
 * `objectFreeze` because guest code in the Worker realm can import this module.
 */
export const SeekWhence = objectFreeze({ Set: "set", Current: "current", End: "end" } as const);
export type SeekWhence = (typeof SeekWhence)[keyof typeof SeekWhence];
