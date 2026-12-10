import { objectFreeze } from "../proc/intrinsics/core.js";
/** Names of the synthetic nodes the filesystem layers serve without storing them. */
export const SyntheticName = objectFreeze({
  NULL: "null",
  STDIN: "stdin",
  STDOUT: "stdout",
  STDERR: "stderr",
} as const);

/** The synthetic resource kinds staged opens, transfers and terminals tag a node with. A
 * synthetic file is one entry of the `/etc` table in core/synthetic-files.ts. */
export const SyntheticKind = objectFreeze({
  NULL_DEVICE: "null-device",
  SYNTHETIC_FILE: "synthetic-file",
} as const);

/** The descriptor a `/dev/stdin`, `/dev/stdout` or `/dev/stderr` alias names. */
export function stdioFdForName(name: string): number | undefined {
  if (name === SyntheticName.STDIN) return 0;
  if (name === SyntheticName.STDOUT) return 1;
  if (name === SyntheticName.STDERR) return 2;
  return undefined;
}
