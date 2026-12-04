import { storageCaseDeadlineMs, storageCaseMarginMs } from "./storage-run-budget.js";

export class StorageCaseTimeout extends Error {
  constructor(name: string, cause?: unknown) {
    super(`Storage case hung: ${name}`, { cause });
  }
}

export async function withStorageTeardown<T>(
  operation: () => Promise<T>,
  teardown: () => Promise<void>,
): Promise<T> {
  let caseTimedOut = false;
  try {
    return await operation();
  } catch (error) {
    caseTimedOut = error instanceof StorageCaseTimeout;
    throw error;
  } finally {
    if (!caseTimedOut) await teardown();
  }
}

async function stopWithDeadline(stop: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      stop(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Browser cleanup timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runStorageCase<T>(
  name: string,
  run: () => Promise<T>,
  stop: () => Promise<void>,
  deadlineMs = storageCaseDeadlineMs,
  cleanupMs = storageCaseMarginMs,
): Promise<T> {
  const expired = Promise.withResolvers<void>();
  const timer = setTimeout(expired.resolve, deadlineMs);
  try {
    const result = await Promise.race([
      run().then((value) => ({ kind: "completed" as const, value })),
      expired.promise.then(() => ({ kind: "expired" as const })),
    ]);
    if (result.kind === "completed") return result.value;
    try {
      await stopWithDeadline(stop, cleanupMs);
    } catch (error) {
      throw new StorageCaseTimeout(name, error);
    }
    throw new StorageCaseTimeout(name);
  } finally {
    clearTimeout(timer);
  }
}
