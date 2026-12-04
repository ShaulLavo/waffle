/**
 * A staging refusal whose undo failed too. The exec caller gets `refusal`; the exec's cleanup
 * joins get `cleanup`, so a failed release is reported where any other failed release is.
 * Kept apart from the broker contracts so the filesystem facade can throw it without loading
 * process services.
 */
export class ExecRollbackError extends Error {
  constructor(
    readonly refusal: unknown,
    readonly cleanup: unknown,
  ) {
    super("Exec staging rollback failed", { cause: cleanup });
  }
}
