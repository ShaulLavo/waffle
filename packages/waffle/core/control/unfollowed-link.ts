/**
 * The errno an open reports for a final symbolic link it does not follow. Linux's `do_open` refuses
 * `O_DIRECTORY` with ENOTDIR before `may_open` refuses everything else with ELOOP. Guest `path_open`
 * and spawn `open` actions share this rule, each passing its own errno numbering.
 */
export function unfollowedLinkErrno<T>(
  directory: boolean,
  errnos: { readonly ENOTDIR: T; readonly ELOOP: T },
): T {
  return directory ? errnos.ENOTDIR : errnos.ELOOP;
}
