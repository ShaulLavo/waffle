import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { isRuntimeFd, RUNTIME_FD_BASE } from "../core/fd-numbering.js";
import type { ResolvedPath } from "../core/filesystem.js";
import { encodePathBytes } from "../core/path-bytes.js";
import { LaneKernel } from "../proc/owner/kernel-lane.js";
import { OpenAccess } from "../core/open-access.js";
import { FcntlFdCmd } from "../vfs/transport/lane-layout.js";
import { openRuntimeSlot } from "../vfs/transport/slot-description.js";
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js";
import { guestModule } from "./fixtures/publication-wasm.js";

const module = guestModule("wasi_snapshot_preview1", [{ name: "fd_close", parameters: ["i32"] }]);

interface ForkRig {
  readonly lane: KernelLane;
  /** Run `body` as a Phase 1 fork child of the lane's process, then exit the child. */
  inForkChild(body: () => void): Promise<void>;
}

/** A kernel lane whose process can enter and exit Phase 1 fork children in its own realm. */
async function withForkRig(run: (rig: ForkRig) => Promise<void>): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  try {
    await sharedFs.ready();
    const identity = sharedFs.createIdentity();
    const lane = createKernelLane({ client: sharedFs.connect(identity), dispose() {} }, module);
    const spawnLane = sharedFs.openSpawnLane(() => {});
    const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch);
    try {
      await lane.fs.client.mkdir(encodePathBytes("/a"));
      await lane.fs.client.mkdir(encodePathBytes("/b"));
      await run({
        lane,
        async inForkChild(body) {
          const childPid = sharedFs.createIdentity().contextKey;
          const forkKey = await kernel.forkEnterChild(identity.laneId, childPid, childPid);
          lane.wasi.descriptors.enterForkChild();
          try {
            body();
          } finally {
            await kernel.forkExitChild(identity.laneId, forkKey, "exit");
            lane.wasi.descriptors.exitForkChild();
          }
        },
      });
    } finally {
      await sharedFs.fenceSpawnLane(spawnLane.laneId);
      sharedFs.releaseSpawnLane(spawnLane.laneId);
      lane.dispose();
      await sharedFs.reapProcess(identity);
    }
  } finally {
    await sharedFs.dispose();
  }
}

/** The inode of absolute `path`, by path, as `FileSystem.stat` reports it. */
function inodeAt(lane: KernelLane, path: string): number {
  return Number(lane.fs.client.statSync(encodePathBytes(path)).ino);
}

/** Whether the lane's process holds slot `fd`. */
function holds(lane: KernelLane, fd: number): boolean {
  try {
    lane.fs.client.fcntlFdSync(fd, FcntlFdCmd.F_GETFD);
    return true;
  } catch {
    return false;
  }
}

test("a Phase 1 fork child keeps the runtime band: a cached directory stays usable there", async () => {
  await withForkRig(async ({ lane, inForkChild }) => {
    const cached = lane.fs.preopen("/a");
    const cachedFd = lane.fs.kernelFd(cached);
    expect(isRuntimeFd(cachedFd)).toBe(true);
    const aInode = inodeAt(lane, "/a");
    await inForkChild(() => {
      expect(holds(lane, cachedFd)).toBe(true);
      expect(lane.fs.stat(cached).ino).toBe(aInode);
    });
    expect(lane.fs.stat(cached).ino).toBe(aInode);
  });
});

test("a band open in a Phase 1 fork child never takes the number of a parent's cached directory", async () => {
  await withForkRig(async ({ lane, inForkChild }) => {
    const cached = lane.fs.preopen("/a");
    const cachedFd = lane.fs.kernelFd(cached);
    const aInode = inodeAt(lane, "/a");
    await inForkChild(() => {
      const childCached = lane.fs.preopen("/b");
      expect(lane.fs.kernelFd(childCached)).not.toBe(cachedFd);
      expect(lane.fs.stat(cached).ino).toBe(aInode);
    });
  });
});

test("a directory a Phase 1 fork child cached never stands for a parent slot at its number", async () => {
  await withForkRig(async ({ lane, inForkChild }) => {
    lane.fs.preopen("/a");
    let childCached = 0;
    let childFd = 0;
    await inForkChild(() => {
      childCached = lane.fs.preopen("/b");
      childFd = lane.fs.kernelFd(childCached);
    });
    // The child's slot is gone with the child; the parent's next band open takes its number.
    expect(holds(lane, childFd)).toBe(false);
    await lane.fs.client.mkdir(encodePathBytes("/c"));
    const parentCached = lane.fs.preopen("/c");
    const parentFd = lane.fs.kernelFd(parentCached);
    expect(parentFd).toBe(childFd);
    // The child's record is forgotten: releasing it closes nothing, and the parent's cache for
    // the child's directory opens it afresh instead of naming the parent's slot.
    lane.fs.release(childCached);
    expect(holds(lane, parentFd)).toBe(true);
    expect(lane.fs.stat(parentCached).ino).toBe(inodeAt(lane, "/c"));
    const reopened = lane.fs.preopen("/b");
    expect(lane.fs.kernelFd(reopened)).not.toBe(parentFd);
    expect(lane.fs.stat(reopened).ino).toBe(inodeAt(lane, "/b"));
  });
});

test("a band slot's close names its incarnation, so a stale close never reaches a new slot", async () => {
  await withForkRig(async ({ lane }) => {
    const first = openRuntimeSlot(lane.fs.client, encodePathBytes("/a"), {
      access: OpenAccess.READ,
      directory: true,
    });
    lane.fs.client.closeFdSync(first.fd, first.slotIncarnation);
    const second = openRuntimeSlot(lane.fs.client, encodePathBytes("/b"), {
      access: OpenAccess.READ,
      directory: true,
    });
    expect(second.fd).toBe(first.fd);
    expect(second.slotIncarnation).not.toBe(first.slotIncarnation);
    expect(() => lane.fs.client.closeFdSync(first.fd, first.slotIncarnation)).toThrow();
    expect(holds(lane, second.fd)).toBe(true);
  });
});

/** The kernel number of `path`'s parent directory, opened as a lookup base under `root`. */
function lookupBase(lane: KernelLane, root: number, path: string): number {
  const first = lane.fs.resolve(root, path) as ResolvedPath;
  const second = lane.fs.resolve(first.parent!, "f") as ResolvedPath;
  return lane.fs.kernelFd(second.parent!);
}

test("a Phase 1 fork child that closes fd 3 reopens its own root in the band", async () => {
  await withForkRig(async ({ lane, inForkChild }) => {
    expect(lane.fs.kernelFd(lane.fs.preopen("/"))).toBe(3);
    const rootInode = inodeAt(lane, "/");
    await inForkChild(() => {
      expect(lane.call("fd_close", 3)).toBe(0);
      const childRoot = lane.fs.preopen("/");
      expect(isRuntimeFd(lane.fs.kernelFd(childRoot))).toBe(true);
      expect(lane.fs.stat(childRoot).ino).toBe(rootInode);
      expect(lane.fs.isRootDirectory(childRoot)).toBe(true);
    });
  });
});

test("a directory a Phase 1 fork child opens at fd 3 never becomes the runtime's root", async () => {
  await withForkRig(async ({ lane, inForkChild }) => {
    lane.fs.preopen("/");
    await lane.fs.client.mkdir(encodePathBytes("/a/x"));
    const rootInode = inodeAt(lane, "/");
    await inForkChild(() => {
      expect(lane.call("fd_close", 3)).toBe(0);
      const opened = lane.fs.client.openSync(encodePathBytes("/a"), {
        access: OpenAccess.READ,
        directory: true,
      });
      expect(opened).toBe(3);
      const childRoot = lane.fs.preopen("/");
      expect(lane.fs.stat(childRoot).ino).toBe(rootInode);
      expect(lane.fs.resolve(childRoot, "x")).toMatchObject({ node: undefined });
    });
  });
});

test("a Phase 1 fork child never writes its view of a parent record into the parent", async () => {
  await withForkRig(async ({ lane, inForkChild }) => {
    const root = lane.fs.preopen("/");
    const rootInode = inodeAt(lane, "/");
    await inForkChild(() => {
      expect(lane.call("fd_close", 3)).toBe(0);
      lane.fs.client.openSync(encodePathBytes("/a"), { access: OpenAccess.READ, directory: true });
      // The child reads the parent's record, which now names whatever sits at fd 3 here; that read
      // must never land in the parent's cache.
      lane.fs.stat(root);
    });
    expect(lane.fs.stat(root).ino).toBe(rootInode);
  });
});

test("a Phase 1 fork child's lookups never evict the parent's lookup bases out of reach", async () => {
  const bases = 4;
  const churn = 300;
  await withForkRig(async ({ lane, inForkChild }) => {
    for (let index = 0; index < bases; index++) {
      await lane.fs.client.mkdir(encodePathBytes(`/d${index}`));
      lane.fs.writeFile(`/d${index}/f`, new Uint8Array(1));
    }
    const root = lane.fs.preopen("/");
    const baseFds = Array.from({ length: bases }, (_, index) =>
      lookupBase(lane, root, `d${index}/f`),
    );
    expect(baseFds.every(isRuntimeFd)).toBe(true);
    await inForkChild(() => {
      for (let index = 0; index < churn; index++) lane.fs.resolve(root, `d${index % bases}/f`);
    });
    // The parent's own lookups evict its bases, which closes their band slots.
    for (let index = 0; index < churn; index++) lane.fs.resolve(root, `d${index % bases}/f`);
    expect(baseFds.filter((fd) => holds(lane, fd))).toEqual([]);
    expect(holds(lane, RUNTIME_FD_BASE)).toBe(false);
  });
});
