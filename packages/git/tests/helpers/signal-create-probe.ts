/**
 * Run the local backend as the CLI does, signal handling included, on the Node adapter, except
 * that the exclusive create of the file whose path ends with `process.argv[2]` creates the file
 * and then never settles: it prints `created` and waits for the test to send a signal. The rest
 * of the arguments are the Git command.
 */
import { runGit } from "../../src/git-command.ts";
import type { GitFilesystem } from "../../src/git-types.ts";
import { nodeGitFilesystem } from "../../src/node-filesystem.ts";
import { removeHeldFilesOnSignal } from "../../src/signals.ts";

removeHeldFilesOnSignal();
const [, , suffix = "", ...argv] = process.argv;
const { promises } = nodeGitFilesystem;
const stalled: GitFilesystem = {
  promises: {
    ...promises,
    async writeFile(path, data, options) {
      await promises.writeFile(path, data, options);
      if (options?.flag !== "wx" || !path.endsWith(suffix)) return;
      process.stdout.write("created\n");
      await new Promise(() => setInterval(() => undefined, 1000));
    },
  },
};
const ignore = async () => undefined;
await runGit(stalled, { argv, cwd: process.cwd(), env: {}, stdout: ignore, stderr: ignore });
