import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { directoryProcesses } from "../proc/directory.js";
import {
  guestRequest,
  ownerVfsFixture,
  type OwnerVfsFixture,
  type OwnerVfsImage,
} from "./owner-spawn-vfs-fixture.js";
import { useGlobalWorkerRestore } from "./helpers/test-worker.js";

// /proc, and `ps`, which reads it, must describe the same processes as the process owner's rows.
// Today /proc renders the filesystem kernel's own process table with its own pid space, so the
// child the owner calls pid 4 with parent 2 is listed by /proc as pid 6 with parent 4. This test
// pins that disagreement: every lookup must succeed and both sides must report exactly today's
// values. When /proc renders from the owner's rows (`procfs-from-owner` in
// docs/architecture/owners.md), the test must open `/proc/<owner pid>/status` and require it to
// equal the owner's row.
setDefaultTimeout(30_000);
useGlobalWorkerRestore(afterEach);

const decoder = new TextDecoder();
const fixtures: OwnerVfsFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.dispose();
});

/** `Pid` and `PPid` from `/proc/<pid>/status`, read through a guest lane. */
async function procStatus(image: OwnerVfsImage, pid: number) {
  const { bytes } = await image.lane.readFile(`/proc/${pid}/status`);
  const field = (name: string) =>
    Number(new RegExp(`^${name}:\\t(\\d+)$`, "m").exec(decoder.decode(bytes))?.[1]);
  return { pid: field("Pid"), parent: field("PPid") };
}

/** The owner's logical pid and parent for every live process row. */
function ownerRows(f: OwnerVfsFixture) {
  return Array.from(directoryProcesses(f.root.directory), (row) => ({
    pid: row.processIdentity.pid,
    parent: row.processIdentity.parentPid,
  }));
}

test("/proc and the process owner disagree on a child after its parent exits", async () => {
  const f = await ownerVfsFixture();
  fixtures.push(f);
  const parent = await f.source();
  const observer = await f.source();
  const child = await f.image(await parent.client.spawnAsync(parent.pid, guestRequest({})));
  await f.retire(parent);
  const owner = ownerRows(f).find((row) => row.pid === child.client.processIdentity.pid);
  expect(owner).toEqual({ pid: 4, parent: 2 });
  // The filesystem kernel's pid for the same child is the only /proc path that exists today.
  expect(child.identity.pid).toBe(6);
  expect(await procStatus(observer, child.identity.pid)).toEqual({ pid: 6, parent: 4 });
});
