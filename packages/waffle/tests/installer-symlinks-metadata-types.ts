import type { Entry, EntryMetadata, ResolvedEntry } from "../browser/shared-fs.js";
import type { ExecutableLeaseHandle, VfsExecutableProvider } from "../proc/registry.js";
import type { HostAcquiredExecutableLease, HostExecutableProbe } from "../vfs/worker/protocol.js";

type Assert<T extends true> = T;
type RawTarget<T> = [Extract<T, { kind: "symlink" }>] extends [never]
  ? false
  : Extract<T, { kind: "symlink" }> extends { target: string }
    ? true
    : false;
type NoChildren<T> = "children" extends keyof T ? false : true;
/** @compileFixture Checked by tsc through tsconfig.tooling.json. */
export type MetadataShape = [
  Assert<RawTarget<Entry>>,
  Assert<RawTarget<EntryMetadata>>,
  Assert<RawTarget<ResolvedEntry>>,
  Assert<NoChildren<Extract<Entry, { kind: "file" }>>>,
  Assert<NoChildren<Extract<Entry, { kind: "symlink" }>>>,
  Assert<NoChildren<Extract<EntryMetadata, { kind: "dir" }>>>,
];

/** @compileFixture Checked by tsc through tsconfig.tooling.json. */
export function target(entry: Entry | EntryMetadata | ResolvedEntry): string | undefined {
  return entry.kind === "symlink" ? entry.target : undefined;
}
/** @compileFixture Checked by tsc through tsconfig.tooling.json. */
export function children(entry: Entry): Map<string, EntryMetadata> | undefined {
  return entry.kind === "dir" ? entry.children : undefined;
}
/** @compileFixture Checked by tsc through tsconfig.tooling.json. */
export function executableProbe(
  metadata: HostExecutableProbe | undefined,
): VfsExecutableProvider["probe"] {
  return async () => metadata;
}
/** @compileFixture Checked by tsc through tsconfig.tooling.json. */
export function executableLeaseInfo(
  lease: HostAcquiredExecutableLease,
): Pick<ExecutableLeaseHandle, "path" | "fileIdentity" | "contentVersion" | "size" | "prefix"> {
  return lease;
}
