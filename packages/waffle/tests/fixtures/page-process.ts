import { expect } from "bun:test";

/**
 * Run `script` as its own Bun page and return the JSON report it prints. A page that keeps its
 * runtime keeps the realm's shared-control allocator, so such cases never share a test's realm.
 */
export async function pageReport(script: string, ...args: string[]): Promise<unknown> {
  const page = Bun.spawn([process.execPath, script].concat(args), {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    page.exited,
    new Response(page.stdout).text(),
    new Response(page.stderr).text(),
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout);
}
