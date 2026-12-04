export const WORKSPACE_DATABASE_PREFIX = "waffle-diskfs-";

export function workspaceDatabaseName(workspace: string): string {
  return `${WORKSPACE_DATABASE_PREFIX}${workspace}`;
}
