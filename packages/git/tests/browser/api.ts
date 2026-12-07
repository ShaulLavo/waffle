import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { installGit, type GitInstallation } from "@waffle-os/git";

/** Dev-only: the in-page API, driven in two steps so the runner can count backend requests. */
let runtime: Runtime | undefined;
let installation: GitInstallation | undefined;
let admissions = 0;

async function git(argv: readonly string[]) {
  if (!installation) throw new Error("Git is not installed");
  let stderr = "";
  const status = await installation.run({
    argv,
    cwd: "/work",
    stdout() {},
    stderr: (bytes) => void (stderr += new TextDecoder().decode(bytes)),
  });
  if (status !== 0) throw new Error(`git ${argv.join(" ")} -> ${status}: ${stderr}`);
}

Reflect.set(globalThis, "gitApi", {
  async install() {
    runtime = createRuntime({
      workers: { fs: new URL("./fs-worker.js", location.href) },
      filesystem: { storage: "memory" },
      onProcessAdmission() {
        admissions++;
      },
    });
    installation = await installGit(runtime);
    await runtime.filesystem.mkdirp("/work");
    return { admissions, disposed: runtime.disposed };
  },
  async use() {
    await git(["init", "-b", "main"]);
    await runtime!.filesystem.writeFile("/work/story.txt", "first line\n");
    await git(["add", "story.txt"]);
    await git(["status"]);
    return { admissions };
  },
  async cleanup() {
    await installation?.dispose();
    await runtime?.dispose();
    return { disposed: runtime?.disposed ?? true };
  },
});
