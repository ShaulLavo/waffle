import type { ExecutableBindingToken, ExecutableRevisionKey } from "../proc/bindings.js";

/** Opaque file identity returned by the host filesystem for conditional replacement. */
export type ProgramFileIdentity = ExecutableRevisionKey["fileIdentity"];
export type ProgramContentVersion = ExecutableRevisionKey["contentVersion"];

export type ProgramFileRevision = ExecutableRevisionKey;

export type ProgramFileMatch =
  | {
      readonly matched: true;
      readonly file: ProgramFileIdentity;
      readonly contentVersion: ProgramContentVersion;
    }
  | { readonly matched: false };

export interface ProgramFsOwner {
  writeFileExclusive(
    path: string,
    bytes: Uint8Array,
    options: { readonly mode: number },
  ): Promise<ProgramFileRevision>;
  matchFileContent(
    path: string,
    expected: Uint8Array,
    options?: {
      readonly ifRevisions?: readonly {
        readonly fileIdentity: ProgramFileIdentity;
        readonly contentVersion?: ProgramContentVersion;
      }[];
    },
  ): Promise<ProgramFileMatch>;
  replaceFileIfMatches(
    path: string,
    bytes: Uint8Array,
    options: {
      readonly ifContent: Uint8Array;
      readonly ifIdentity?: ProgramFileIdentity;
      readonly ifContentVersion?: ProgramContentVersion;
    },
  ): Promise<ProgramFileRevision | undefined>;
  removeFileIfMatches(
    path: string,
    options: {
      readonly ifContent: Uint8Array;
      readonly ifIdentity?: ProgramFileIdentity;
      readonly ifContentVersion?: ProgramContentVersion;
    },
  ): Promise<boolean>;
  reserveProgramBinding(
    path: string,
    program: Parameters<import("../runtime.js").Runtime["registerProgram"]>[1],
    ownerGroupId: symbol,
  ): ExecutableBindingToken;
  beginScriptRebind(fileIdentity: ProgramFileIdentity): () => void;
  rebindScriptGroup(
    ownerGroupId: symbol,
    oldRevision: ProgramFileRevision,
    nextRevision: ProgramFileRevision,
  ): void;
}

/**
 * Each runtime's private filesystem and binding hooks for `installPrograms`, never exposed on
 * `runtime.filesystem`.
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
