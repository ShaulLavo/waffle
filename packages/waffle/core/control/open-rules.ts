// The open(2) rules guest `path_open` and spawn `open` actions share. Each caller passes its own
// errno numbering: WASI for core, Linux for the filesystem kernel.

/**
 * The errno an open reports for a final symbolic link it does not follow. Linux's `do_open` refuses
 * `O_DIRECTORY` with ENOTDIR before `may_open` refuses everything else with ELOOP.
 */
export function unfollowedLinkErrno<T>(
  directory: boolean,
  errnos: { readonly ENOTDIR: T; readonly ELOOP: T },
): T {
  return directory ? errnos.ENOTDIR : errnos.ELOOP;
}

/** What an open asks of the file it reaches. */
export interface OpenIntent {
  readonly create: boolean;
  readonly exclusive: boolean;
  readonly truncate: boolean;
  readonly write: boolean;
  readonly directory: boolean;
}

/**
 * The errno an open reports for a descriptor name such as `/dev/fd/N`, or undefined when it opens
 * the descriptor's file. On Linux the name is a symbolic link to the open file: `O_EXCL`, which
 * implies `O_NOFOLLOW`, finds it (EEXIST), and an open that does not follow it finds the link.
 * `O_CREAT` alone opens the file without creating anything.
 */
export function descriptorNameErrno<T>(
  intent: Pick<OpenIntent, "create" | "exclusive" | "directory">,
  follow: boolean,
  errnos: { readonly EEXIST: T; readonly ENOTDIR: T; readonly ELOOP: T },
): T | undefined {
  if (intent.create && intent.exclusive) return errnos.EEXIST;
  if (!follow) return unfollowedLinkErrno(intent.directory, errnos);
  return undefined;
}

/**
 * Whether an open refuses an existing directory with EISDIR, as Linux's `do_open` and `may_open`
 * do: `O_CREAT`, write access, or `O_TRUNC`, which `build_open_flags` turns into a write.
 */
export function refusesDirectoryOpen(
  intent: Pick<OpenIntent, "create" | "truncate" | "write">,
): boolean {
  return intent.create || intent.truncate || intent.write;
}

/**
 * The errno for `O_CREAT` of a name ending in '/' whose parents resolved, as Linux's
 * `open_last_lookups` and `do_open` give it: nothing is created or followed. A last component of
 * `.`, `..` or the root names a directory that already exists, EEXIST under `O_EXCL`; anything
 * else is EISDIR.
 */
export function slashedCreateErrno<T>(
  lastIsDot: boolean,
  exclusive: boolean,
  errnos: { readonly EISDIR: T; readonly EEXIST: T },
): T {
  return lastIsDot && exclusive ? errnos.EEXIST : errnos.EISDIR;
}
