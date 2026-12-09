import { WASI_GRANT_ALL, wasiRightsToKernelMask } from "../vfs/kernel/grant.ts";

/**
 * The WASI rights whose kernel projection stays within `kernelRights`. Narrowing a slot's grant to
 * this base with `kernelRights: true` leaves it exactly those kernel rights (plus the ones every
 * descriptor keeps), which is how a test reaches a kernel-attenuated slot through the public op.
 */
export function wasiBaseWithin(kernelRights: bigint, socket = false): bigint {
  const always = wasiRightsToKernelMask(0n, socket);
  let kept = 0n;
  for (let bit = 1n; bit <= WASI_GRANT_ALL; bit <<= 1n) {
    if ((WASI_GRANT_ALL & bit) === 0n) continue;
    const required = wasiRightsToKernelMask(bit, socket) & ~always;
    if ((kernelRights & required) === required) kept |= bit;
  }
  return kept;
}
