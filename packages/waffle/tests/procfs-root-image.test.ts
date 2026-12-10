import { afterEach, expect, test } from "bun:test";
import { requestedImage, type ProgramRequest } from "../vfs/kernel/image-record.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import type { CallerContext } from "../vfs/types.js";
import { KernelRequestType } from "../vfs/worker/protocol.js";
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js";
import { ownerVfsFixture } from "./owner-spawn-vfs-fixture.js";

// An adopted root runs the program its embedder names, so `/proc` names the root and every child
// it forks after that program, as Linux names a forked shell after the shell.
const SHELL: ProgramRequest = { executable: "/bin/sh", argv: ["sh", "-i"] };
const ROOT = 170;
const CHILD = 171;
const CHILD_TASK = 320;
const decoder = new TextDecoder();
const envs: KernelEnv[] = [];
const fixtures: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose();
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

const caller = (context: number): CallerContext => ({
  uid: 1000,
  gid: 1000,
  groups: [],
  contextKey: context,
  umask: 0o022,
});

test("adopting a root with a program gives the root's record that program's image", async () => {
  const fixture = await ownerVfsFixture({ rootProgram: SHELL });
  fixtures.push(fixture);
  const identity = (fixture.root.data as { filesystem: VfsIdentity }).filesystem;
  expect(fixture.processTable.requireProcess(identity.contextKey).image).toEqual(
    requestedImage(SHELL.executable, SHELL.argv),
  );
});

test("a fork child of an adopted root shows the root's name and argv", async () => {
  const env = await createKernelEnv();
  envs.push(env);
  const txId = (await env.spawns.handle(
    {
      id: 0,
      type: KernelRequestType.INIT_PROCESS_CWD,
      context: ROOT,
      caller: caller(ROOT),
      cwd: "/",
      program: SHELL,
    },
    0,
  )) as number;
  await env.spawns.handle({ id: 0, type: KernelRequestType.COMMIT_PROCESS_CWD, txId }, 0);
  const root = env.attachGuest(caller(ROOT));
  const auth = await env.attachAuthority();
  await auth.kernel.forkEnterChild(root.laneId, CHILD, CHILD_TASK);

  // The owner publishes the child at its commit turn.
  await env.spawns.handle({ id: 0, type: KernelRequestType.PUBLISH_PROCESS, context: CHILD }, 0);
  const child = env.processTable.requireProcess(CHILD);
  expect(child.taskPid).toBe(CHILD_TASK);
  expect(decoder.decode(child.image!.comm)).toBe("sh");
  expect(decoder.decode(child.image!.cmdline)).toBe("sh\0-i\0");

  // A later image the page resolves for the root replaces the one it was adopted with.
  env.processTable.publishImage(ROOT, ["/bin/sh", "-i"], "/bin/sh");
  expect(env.processTable.requireProcess(ROOT).image?.exePath).toEqual(
    new TextEncoder().encode("/bin/sh"),
  );
});
