import { FilesystemError, type FileSystem } from "../../core/filesystem.js";

// Optional FileSystem members, including the nonblocking extensions the process ABI probes.
const optionalCapabilities = new Set<PropertyKey>([
  "descriptorControl",
  "locks",
  "watches",
  "machineId",
  "signal",
  "directDisabled",
  "tryRead",
  "tryWrite",
  "tryAppend",
  "ioReadiness",
  "ioPending",
  "readiness",
]);
const ENOTCAPABLE = 76;

/**
 * A filesystem for guests run with no preopens, such as trap fixtures. Optional capabilities are
 * absent and every operation fails with ENOTCAPABLE, so an unexpected filesystem call is loud.
 */
export function noFilesystem(): FileSystem {
  return new Proxy({} as FileSystem, {
    get(_target, key) {
      if (optionalCapabilities.has(key)) return undefined;
      return () => {
        throw new FilesystemError(ENOTCAPABLE, `fixture has no filesystem: ${String(key)}`);
      };
    },
  });
}
