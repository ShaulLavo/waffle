import { ErrnoName } from "./errno-name.js";

/**
 * The errno an open reports for a final symbolic link it does not follow. Linux's `do_open` refuses
 * `O_DIRECTORY` with ENOTDIR before `may_open` refuses everything else with ELOOP. Guest `path_open`
 * and spawn `open` actions share this rule, each mapping the name to its own errno numbering.
 */
export function unfollowedLinkErrno(directory: boolean): ErrnoName {
  return directory ? ErrnoName.ENOTDIR : ErrnoName.ELOOP;
}
