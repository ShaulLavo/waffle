/**
 * Run the local backend as the CLI does, signal handling included, on the Node adapter, except
 * that the first rename into `.git/index` or `.git/index.lock` never finishes: it prints
 * `renaming` and waits for the test to send a signal.
 */
import { runGit } from "../../src/git-command.ts";
import type { GitFilesystem } from "../../src/git-types.ts";
import { nodeGitFilesystem } from "../../src/node-filesystem.ts";
import { removeHeldFilesOnSignal } from "../../src/signals.ts";

removeHeldFilesOnSignal();
const { promises } = nodeGitFilesystem;
const stalled: GitFilesystem = {
  promises: {
    ...promises,
    async rename(from, to) {
      if (!to.endsWith("/.git/index")) return promises.rename(from, to);
      process.stdout.write("renaming\n");
      await new Promise(() => setInterval(() => undefined, 1000));
    },
  },
};
const ignore = async () => undefined;
await runGit(stalled, {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {},
  stdout: ignore,
  stderr: ignore,
});
