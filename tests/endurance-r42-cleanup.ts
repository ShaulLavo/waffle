export class EnduranceCleanup {
  private readonly failures: unknown[] = [];
  record(reason: unknown) {
    if (!this.failures.some((failure) => Object.is(failure, reason))) this.failures.push(reason);
  }
  async attempt(release: () => unknown): Promise<boolean> {
    try {
      await release();
      return true;
    } catch (reason) {
      this.record(reason);
      return false;
    }
  }
  finish() {
    if (this.failures.length === 1) throw this.failures[0];
    if (this.failures.length)
      throw new AggregateError(this.failures, "Endurance cleanup failed", {
        cause: this.failures[0],
      });
  }
}

export async function withEnduranceCleanup<T>(
  work: () => Promise<T>,
  cleanup: (failures: EnduranceCleanup) => Promise<void>,
): Promise<T> {
  const failures = new EnduranceCleanup();
  try {
    return await work();
  } catch (reason) {
    failures.record(reason);
    throw reason;
  } finally {
    await failures.attempt(() => cleanup(failures));
    failures.finish();
  }
}

export function formatEnduranceFailure(reason: unknown): string {
  const message = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  if (!(reason instanceof AggregateError)) return message;
  return [message].concat(Array.from(reason.errors, formatEnduranceFailure)).join("\n");
}
