// A consumer that names every VFS value and type through the package entries alone.
import {
  Errno,
  VfsErrnoError,
  type DirectoryEntry,
  type Durability,
  type EntryCondition,
  type ErrnoCode,
  type FileStage,
  type FilesystemWatchBatch,
  type FilesystemWatchOptions,
  type Publication,
  type RootedFilesystem,
  type VfsPathStat,
} from "@waffle-os/runtime";
import {
  Errno as WorkspaceErrno,
  VfsErrnoError as WorkspaceErrnoError,
} from "@waffle-os/runtime/workspaces";

/** @compileFixture Branches on errno codes, never on message text. */
export function isPublishConflict(error: unknown): boolean {
  const codes: readonly ErrnoCode[] = [Errno.ESTALE, WorkspaceErrno.EEXIST];
  if (!(error instanceof VfsErrnoError || error instanceof WorkspaceErrnoError)) return false;
  return codes.includes(error.errno);
}

/** @compileFixture */
export function publish<D extends Durability>(
  root: RootedFilesystem,
  path: string,
  stage: FileStage,
  condition: EntryCondition,
  durability: D,
): Promise<Publication<D>> {
  return root.replaceFile(path, stage, { ...condition, operation: "op", durability });
}

/** @compileFixture */
export async function entries(
  root: RootedFilesystem,
): Promise<readonly (readonly [DirectoryEntry, VfsPathStat])[]> {
  const found: (readonly [DirectoryEntry, VfsPathStat])[] = [];
  for await (const page of root.readdir(".")) {
    for (const entry of page) found.push([entry, await root.stat(entry.name)]);
  }
  return found;
}

/** @compileFixture */
export const onBatch: NonNullable<FilesystemWatchOptions["onBatch"]> = (
  batch: FilesystemWatchBatch,
) => void batch.events;
