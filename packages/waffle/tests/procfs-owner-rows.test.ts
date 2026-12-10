import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { directoryProcesses } from "../proc/directory.js";
import {
  guestRequest,
  ownerVfsFixture,
  type OwnerVfsFixture,
  type OwnerVfsImage,
} from "./owner-spawn-vfs-fixture.js";
import { useGlobalWorkerRestore } from "./helpers/test-worker.js";
import { Errno } from "../vfs/errno.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

// /proc, and `ps`, which reads it, must describe the same processes as the process owner's rows.
// The filesystem kernel names a context by its context key, never a pid; `/proc` lists the owner
// task id each context runs for, so a child's `/proc/<owner pid>/status` matches the owner's row.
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

/** The numeric names `/proc` lists. */
async function procPids(lane: VfsGuestClient): Promise<string[]> {
  const entries = await lane.readdir("/proc");
  return entries.map((entry) => decoder.decode(entry.name)).filter((name) => /^\d+$/.test(name));
}

/** The owner's logical pid and parent for every live process row. */
function ownerRows(f: OwnerVfsFixture) {
  return Array.from(directoryProcesses(f.root.directory), (row) => ({
    pid: row.processIdentity.pid,
    parent: row.processIdentity.parentPid,
  }));
}

test("/proc and the process owner agree on a child after its parent exits", async () => {
  const f = await ownerVfsFixture();
  fixtures.push(f);
  const parent = await f.source();
  const observer = await f.source();
  const child = await f.image(await publishHostSpawn(parent.client, parent.pid, guestRequest({})));
  await f.retire(parent);
  const owner = ownerRows(f).find((row) => row.pid === child.client.processIdentity.pid);
  expect(owner).toBeDefined();
  expect(await procStatus(observer, owner!.pid)).toEqual(owner!);
  // The context key is not a pid: no /proc entry answers to it.
  expect(child.identity.contextKey).not.toBe(owner!.pid);
  await expect(
    observer.lane.readFile(`/proc/${child.identity.contextKey}/status`),
  ).rejects.toThrow();
});

test("/proc/self names the caller's owner task, and an embedder identity has none", async () => {
  const f = await ownerVfsFixture();
  fixtures.push(f);
  const parent = await f.source();
  const child = await f.image(await publishHostSpawn(parent.client, parent.pid, guestRequest({})));
  expect(decoder.decode(await child.lane.readlink("/proc/self"))).toBe(String(child.pid));
  expect(decoder.decode(await parent.lane.readlink("/proc/self"))).toBe(String(parent.pid));
  // `filesystem.createIdentity()` makes a real context and lane that run for no owner task.
  const connection = f.fs.connect(f.fs.createIdentity());
  const embedder = new VfsGuestClient({
    laneId: connection.laneId,
    sab: connection.sab,
    doorbellPort: connection.port,
    ownerEpoch: connection.ownerEpoch,
    caller: connection.caller,
  });
  try {
    expect(await embedder.readdir("/")).toBeDefined();
    await expect(embedder.readlink("/proc/self")).rejects.toMatchObject({ errno: Errno.ENOENT });
    expect(await procPids(embedder)).not.toContain(String(connection.contextKey));
  } finally {
    embedder.close();
  }
});
