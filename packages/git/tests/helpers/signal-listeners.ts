/**
 * Run the local backend with the CLI's signal handling on the Node adapter, then print how many
 * SIGINT listeners the command left installed.
 */
import { runGit } from "../../src/git-command.ts";
import { nodeGitFilesystem } from "../../src/node-filesystem.ts";
import { removeHeldFilesOnSignal } from "../../src/signals.ts";

removeHeldFilesOnSignal();
const ignore = async () => undefined;
const status = await runGit(nodeGitFilesystem, {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {},
  stdout: ignore,
  stderr: ignore,
});
if (status !== 0) throw new Error(`git ${process.argv.slice(2).join(" ")} exited ${status}`);
process.stdout.write(`listeners ${process.listenerCount("SIGINT")}\n`);
