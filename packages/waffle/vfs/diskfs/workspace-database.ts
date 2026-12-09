export const WORKSPACE_DATABASE_PREFIX = "waffle-diskfs-";

export function workspaceDatabaseName(workspace: string): string {
  return `${WORKSPACE_DATABASE_PREFIX}${workspace}`;
}

/** The IndexedDB transaction modes the disk and workspace catalog stores are opened in. */
export const IdbTxMode = {
  READONLY: "readonly",
  READWRITE: "readwrite",
} as const satisfies Record<string, IDBTransactionMode>;
