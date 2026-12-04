function launchProcessGroups(error: unknown, options: ErrorOptions | undefined): number[] {
  const unconfirmed = new Error("Playwright launch failed without a complete process log", options);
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

/** Playwright may reject before its browser exits. Only use its process-group
 * records for the bundled Firefox on Linux and macOS, where Gecko launches its
 * children in the browser's group. macOS WebKit can use launchd for XPC helpers. */
export async function confirmPlaywrightLaunchExit(
  engine: string,
  error: unknown,
  deadline: number,
  options: ErrorOptions | undefined,
): Promise<void> {
  const groups = launchProcessGroups(error, options);
  const platform = process.platform;
  const macWebKit = engine === "webkit" && platform === "darwin";
  if (!groups.length && !macWebKit) return;
  if (engine !== "firefox" || (platform !== "linux" && platform !== "darwin"))
    throw new Error(
      `Cannot confirm ${engine} shutdown from process groups on ${platform}`,
      options,
    );
  while (groups.some(groupExists)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(
        `Playwright process groups still live after launch failure (${groups.join(", ")})`,
        options,
      );
    }
    await Bun.sleep(Math.min(25, remaining));
  }
}
