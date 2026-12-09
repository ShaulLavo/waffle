import type { DescriptorControl } from "../../core/filesystem.js";

/**
 * Mark `fs` as served by no fs kernel. Fixtures that stub filesystem calls over a lane nobody
 * serves use this so their descriptor table keeps guest-only bindings instead of asking a kernel
 * for descriptor slots.
 */
export function detachKernelDescriptors(fs: { descriptorControl?: DescriptorControl }): void {
  delete fs.descriptorControl;
}
