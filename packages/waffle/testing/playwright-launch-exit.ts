function launchProcessGroups(error: unknown): number[] {
  const unconfirmed = new Error("Playwright launch failed without a complete process log", {
    cause: error,
  });
  if (!(error instanceof Error) || !("log" in error) || !Array.isArray(error.log))
    throw unconfirmed;
  const log: readonly unknown[] = error.log;
  const groups: number[] = [];
  let attempts = 0;
  for (const entry of log) {
    if (typeof entry !== "string") throw unconfirmed;
    if (entry.startsWith("  - <launching> ")) attempts++;
    const pid = /^  - <launched> pid=(\d+)$/.exec(entry)?.[1];
    if (pid) groups.push(Number(pid));
  }
  if (
    attempts > 0 &&
    attempts === groups.length &&
    groups.every((pid) => Number.isSafeInteger(pid) && pid > 1)
  )
    return groups;
  if (
    log.length === 0 &&
    /: Failed to launch \w+ because executable doesn't exist at /.test(error.message)
  )
    return [];
  throw unconfirmed;
}

function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

/** Playwright may reject while its asynchronous launch cleanup still owns the profile.
 * Its call log records the PID of each detached browser process group it started. */
export async function confirmPlaywrightLaunchExit(error: unknown, deadline: number): Promise<void> {
  const groups = launchProcessGroups(error);
  if (!groups.length) return;
  if (process.platform === "win32")
    throw new Error("Cannot confirm Playwright process tree exit", { cause: error });
  while (groups.some(groupExists)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(
        `Playwright process groups still live after launch failure (${groups.join(", ")})`,
        {
          cause: error,
        },
      );
    }
    await Bun.sleep(Math.min(25, remaining));
  }
}
