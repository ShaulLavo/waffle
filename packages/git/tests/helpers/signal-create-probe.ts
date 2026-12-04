/**
 * Run the local backend as the CLI does, signal handling included, on the Node adapter, and
 * stall around the exclusive create of the file whose path ends with `process.argv[3]`. With
 * `process.argv[2]` set to `created`, the create finishes and the next filesystem call never
 * settles. With `before`, the create itself never starts. Either way the probe prints `stalled`
 * and waits for the test to send a signal. The rest of the arguments are the Git command.
 */
import { runGit } from "../../src/git-command.ts";
import type { GitFilesystem } from "../../src/git-types.ts";
import { nodeGitFilesystem } from "../../src/node-filesystem.ts";
import { removeHeldFilesOnSignal } from "../../src/signals.ts";

removeHeldFilesOnSignal();
const [, , mode = "", suffix = "", ...argv] = process.argv;
const { promises } = nodeGitFilesystem;
let stallNext = false;

function stall(): Promise<never> {
  process.stdout.write("stalled\n");
  return new Promise(() => setInterval(() => undefined, 1000));
}

const watched = Object.fromEntries(
  Object.entries(promises).map(([name, call]) => [
    name,
    async (...args: unknown[]) => {
      if (stallNext) return stall();
      const [path, , options] = args as [string, unknown, { flag?: string } | undefined];
      const target = name === "writeFile" && options?.flag === "wx" && path.endsWith(suffix);
      if (target && mode === "before") return stall();
      const result = await (call as (...args: unknown[]) => Promise<unknown>)(...args);
      if (target) stallNext = true;
      return result;
    },
  ]),
) as GitFilesystem["promises"];
const ignore = async () => undefined;
await runGit({ promises: watched }, { argv, cwd: process.cwd(), env: {}, stdout: ignore, stderr: ignore });
