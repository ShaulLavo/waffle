/** Opaque file identity returned by the host filesystem for conditional replacement. */
export type ProgramFileIdentity = string;

export type ProgramFileMatch =
  | { readonly matched: true; readonly file: ProgramFileIdentity }
  | { readonly matched: false };

export interface ProgramFsOwner {
  matchFileContent(
    path: string,
    expected: Uint8Array,
    options?: { readonly ifIdentities?: readonly ProgramFileIdentity[] },
  ): Promise<ProgramFileMatch>;
  replaceFileIfMatches(
    path: string,
    bytes: Uint8Array,
    options: {
      readonly ifContent: Uint8Array;
      readonly ifIdentity?: ProgramFileIdentity;
    },
  ): Promise<ProgramFileIdentity | undefined>;
}

/**
 * Each runtime's private filesystem hooks for `installPrograms` (read-only marker matching
 * and identity-bound conditional content replacement), never exposed on `runtime.filesystem`.
 */
export const programFsOwners = new WeakMap<object, ProgramFsOwner>();

/** Look up the private filesystem owner registered by `createRuntime`, following wrappers. */
export function getProgramFsOwner(runtime: object): ProgramFsOwner {
  let current: object | null = runtime;
  while (current !== null) {
    const owner = programFsOwners.get(current);
    if (owner) return owner;
    current = Object.getPrototypeOf(current) as object | null;
  }
  throw new TypeError("Runtime was not created by createRuntime");
}
