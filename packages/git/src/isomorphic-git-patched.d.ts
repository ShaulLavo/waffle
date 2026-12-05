// The functions Waffle's patch adds to upstream's entries; see `scripts/patch-git-source.ts`.
import "isomorphic-git";
import type { GitConfigManager as ConfigManager } from "isomorphic-git/managers";

declare module "isomorphic-git" {
  /** One `packed-refs` record and its byte range in the sorted file. */
  export interface PackedRefRecord {
    readonly name: string;
    readonly oid: string;
    readonly peeled: string | undefined;
    /** The name fails the ref format but is safe, so native keeps it and no lookup finds it. */
    readonly broken: boolean;
    readonly start: number;
    readonly end: number;
  }
  /** `packed-refs` read as native `refs/packed-backend.c` reads it; methods throw where native dies. */
  export interface PackedRefs {
    /** The object a full ref name holds, found by native's binary search. */
    get(name: string): string | undefined;
    has(name: string): boolean;
    /** The records under a prefix, as native iteration reads them. */
    list(prefix: string, includeBroken?: boolean): PackedRefRecord[];
    /** The file without the named records, as native writes it, or null when none is there. */
    without(names: readonly string[]): Uint8Array | null;
  }
  export function readPackedRefs(bytes: Uint8Array | null | undefined, path: string): PackedRefs;
  /** Native `check_refname_format` with `REFNAME_ALLOW_ONELEVEL`. */
  export function checkRefnameFormat(name: string): boolean;
  /** Native `files_read_raw_ref`: a loose ref's contents, `undefined` when packed-refs decides,
   * or `""` for a broken one. */
  export function readLooseRef(
    promises: GitFilesystem["promises"],
    gitdir: string,
    ref: string,
  ): Promise<string | undefined>;
  /**
   * The sorted object IDs a pack index lists, read through the command's pack index cache; null
   * for an index without a regular pack beside it, which native never registers, and undefined
   * for one native `load_idx` refuses. A version 1 index is refused with an error whose
   * `code` is `UnsupportedPackIndex`.
   */
  export function packIndexObjects(
    fs: GitFilesystem,
    cache: object,
    filename: string,
  ): Promise<readonly string[] | null | undefined>;
  /** Upstream's config reader and writer, which the core entry already bundles. */
  export const GitConfigManager: typeof ConfigManager;
  /**
   * `sizeChanges: false` lists a file whose size alone changed as unmodified. `statChanges: true`
   * lists a file whose stats differ from its index entry outside the racy window as modified,
   * whatever its content hashes to. `modeChanges: true` lists a file whose mode differs from its
   * index entry as modified: a change of file type always, the executable bit only with
   * `core.fileMode`. `nested: true` lists a repository inside the work tree that the index has
   * nothing under as one untracked row, `sub/`, as native lists untracked entries, and lists only
   * what HEAD has inside it; every other row stays exact. `unreadable` is told, in index order,
   * each tracked file missing from the listing that `lstat` fails on for another reason than its
   * absence, in place of the command printing it; its row keeps only its staged change.
   */
  export function statusMatrix(args: {
    fs: FsClient;
    dir: string;
    gitdir?: string;
    ref?: string;
    filepaths?: string[];
    filter?: (filepath: string) => boolean;
    cache?: object;
    ignored?: boolean;
    refresh?: boolean;
    sizeChanges?: boolean;
    statChanges?: boolean;
    modeChanges?: boolean;
    nested?: boolean;
    unreadable?: (filepath: string, error: unknown) => void | Promise<void>;
  }): Promise<StatusRow[]>;
}

declare module "isomorphic-git/managers" {
  /** The tree parser's reserved-name rule, which the patched managers entry exports. */
  export function isReservedEntryName(name: string): boolean;
}
