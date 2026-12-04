/**
 * A filesystem staging refusal whose undo failed too: an exec successor's staging, or a
 * spawned child's page attach. The caller gets `refusal`; the cleanup joins get `cleanup`, so
 * a failed release is reported where any other failed release is. Kept apart from the broker
 * contracts so the filesystem facade can throw it without loading process services.
 */
export class RollbackError extends Error {
  constructor(
    readonly refusal: unknown,
    readonly cleanup: unknown,
  ) {
    super("Filesystem staging rollback failed", { cause: cleanup });
  }
}
