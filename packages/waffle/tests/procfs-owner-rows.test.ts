import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { directoryProcesses } from "../proc/directory.js";
import {
  guestRequest,
  ownerVfsFixture,
  type OwnerVfsFixture,
  type OwnerVfsImage,
} from "./owner-spawn-vfs-fixture.js";

// /proc, and `ps`, which reads it, must describe the same processes as the process owner's rows.
// Today /proc renders the filesystem kernel's own process table with its own pid space, so the
// child the owner calls pid 4 with parent 2 is pid 6 with parent 4 in /proc. The test is known to
// fail until /proc renders from the owner's rows (`procfs-from-owner` in
// docs/architecture/owners.md). `test.failing` fails as soon as both agree, so that change must
// turn it into a plain `test`.
setDefaultTimeout(30_000);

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

test.failing(
  "/proc reports the process owner's pid and parent after the parent exits",
  async () => {
    const f = await ownerVfsFixture();
    fixtures.push(f);
    const parent = await f.source();
    const observer = await f.source();
    const child = await f.image(await parent.client.spawnAsync(parent.pid, guestRequest({})));
    await f.retire(parent);
    const owner = ownerRows(f).find((row) => row.pid === child.client.processIdentity.pid);
    expect(owner).toBeDefined();
    expect(await procStatus(observer, child.identity.pid)).toEqual(owner!);
  },
);
