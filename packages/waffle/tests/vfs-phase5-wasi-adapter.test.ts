import { describe, expect, test } from "bun:test";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { AdmittedGuestLane } from "../vfs/worker/protocol.js";
import { makeLaneSab } from "./helpers/authority-kernel-env.js";
import { LaneKernel } from "../proc/owner/kernel-lane.js";
import { procRows } from "./fixtures/proc-rows.js";
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../vfs/transport/lane-layout.js";

/** A lane id clear of the guest lanes this test admits. */
const AUTHORITY_LANE = 9_000;

describe("VFS Phase 5 WASI adapter & kernel worker host", () => {
  test("drives full WASI Preview1 + runtime_fs operations over a real Worker SAB lane", async () => {
    const host = new VfsKernelWorkerHost();
    try {
      const initRes = await host.handleRequest({
        id: 1,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs", rootMode: 0o755 },
            { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
            { at: "/run", type: "tmpfs", rootMode: 0o755, createMountPoint: true },
            { at: "/proc", type: "procfs", createMountPoint: true },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      });
      expect(initRes.response.ok).toBe(true);

      const admit = await host.handleRequest({ id: 2, type: "admitLane", context: 42 });
      expect(admit.response.ok).toBe(true);
      if (!admit.response.ok) throw new Error(admit.response.message);
      const source = admit.response.result as AdmittedGuestLane;
      // The guest runs as task 43, spawned by 42, so `/proc/self` names it. A spawn names its
      // child's task over the process owner's authority lane.
      const authoritySab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
      Atomics.store(new Int32Array(authoritySab), WORD_OWNER_EPOCH, 1);
      const authority = await host.handleRequest({
        id: 6,
        type: "attachAuthorityLane",
        laneId: AUTHORITY_LANE,
        sab: authoritySab,
      });
      expect(authority.response.ok).toBe(true);
      await new LaneKernel(authoritySab, 1).spawnFds(source.context, 43, [], {
        taskPid: 43,
      });
      // `/proc` lists the processes the owner's rows hold: 42's row, and 43's under it.
      const rows = procRows(42, source.context);
      rows.add(43, 43);
      const mapped = await host.handleRequest({
        id: 5,
        type: "setProcessDirectory",
        root: 42,
        directory: rows.directory,
      });
      expect(mapped.response.ok).toBe(true);
      const sab = makeLaneSab(source.ownerEpoch);
      const channel = new MessageChannel();
      const attached = await host.handleRequest({
        id: 8,
        type: "attachSpawnedLane",
        laneId: source.laneId + 1,
        context: 43,
        sab,
        doorbellPort: channel.port1,
        mode: "adopt",
        sourceContext: source.context,
        parentCaller: source.caller,
      });
      expect(attached.response.ok).toBe(true);
      const published = await host.handleRequest({ id: 9, type: "publishProcess", context: 43 });
      expect(published.response.ok).toBe(true);
      const lane = {
        laneId: source.laneId + 1,
        sab,
        doorbellPort: channel.port2,
        ownerEpoch: source.ownerEpoch,
        caller: { ...source.caller, contextKey: 43 },
      };

      const workerUrl = new URL("./vfs-phase5-wasi-worker.ts", import.meta.url).href;
      const worker = new Worker(workerUrl, { type: "module" });
      try {
        const result = await new Promise<{
          ok: boolean;
          wasiSize?: number;
          text?: string;
          error?: string;
        }>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent) => resolve(event.data);
          worker.onerror = (event: ErrorEvent) => reject(new Error(event.message));
          worker.postMessage(
            {
              laneId: lane.laneId,
              sab: lane.sab,
              doorbellPort: lane.doorbellPort,
              ownerEpoch: lane.ownerEpoch,
              caller: lane.caller,
            },
            [lane.doorbellPort],
          );
        });
        if (!result.ok) throw new Error(result.error ?? "Worker failed");
        expect(result.wasiSize).toBe(19);
        expect(result.text).toBe("export default 42;\n");

        // Verify host-side readFile, listFiles, conditional remove(ifContent), and host watch
        const hostRead = await host.handleRequest({ id: 3, type: "readFile", path: "/hello.txt" });
        expect(hostRead.response.ok).toBe(true);
        if (hostRead.response.ok) {
          expect(new TextDecoder().decode(hostRead.response.result as Uint8Array)).toBe("hello");
        }
        const filesRes = await host.handleRequest({ id: 4, type: "listFiles", path: "/sub" });
        expect(filesRes.response.ok).toBe(true);
        if (filesRes.response.ok) {
          const files = (filesRes.response.result as readonly string[]).toSorted();
          expect(files).toEqual(["/sub/item.js", "/sub/watched.txt"]);
        }
        const badRemove = await host.handleRequest({
          id: 5,
          type: "remove",
          path: "/hello.txt",
          ifContent: new TextEncoder().encode("wrong"),
        });
        expect(badRemove.response.ok).toBe(false);
        const goodRemove = await host.handleRequest({
          id: 6,
          type: "remove",
          path: "/hello.txt",
          ifContent: new TextEncoder().encode("hello"),
        });
        expect(goodRemove.response.ok).toBe(true);
      } finally {
        worker.terminate();
      }
    } finally {
      await host.dispose();
    }
  });
});

test("guest traversal beneath a preopen crosses mounts without escaping the preopen", async () => {
  const { SharedFilesystem } = await import("../browser/shared-fs.js");
  const { VfsRuntimeClient } = await import("../vfs/runtime-bridge.js");
  const filesystem = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  try {
    await filesystem.mkdirp("/run/sub");
    const guest = new VfsRuntimeClient(filesystem.fork());
    try {
      const root = guest.preopen("/");
      for (const path of ["run", "run/sub", "proc", "dev/null"]) {
        const resolved = guest.resolve(root, path);
        expect(typeof resolved === "number" ? resolved : resolved.node !== undefined).toBe(true);
      }
      const run = guest.preopen("/run");
      expect(guest.resolve(run, "sub/../..")).toBe(63);
      expect(guest.resolve(run, "..")).toBe(63);
      // Unsupported special mode bits reject with WASI ENOTSUP (58): sticky is allowed only on dirs.
      guest.writeFile("/run/sticky.txt", new TextEncoder().encode("x"));
      const stickyFile = guest.resolve(root, "run/sticky.txt");
      expect(typeof stickyFile === "object" && stickyFile.node !== undefined).toBe(true);
      const fileHandle = (stickyFile as { readonly node: number }).node;
      expect(guest.setMode(fileHandle, 0o4755)).toBe(58);
      expect(guest.setMode(fileHandle, 0o2755)).toBe(58);
      expect(guest.setMode(fileHandle, 0o1644)).toBe(58);
      expect(guest.setMode(fileHandle, 0o644)).toBe(0);
      expect(guest.setMode(run, 0o2755)).toBe(58);
      expect(guest.setMode(run, 0o1777)).toBe(0);
      expect(guest.stat(run).mode).toBe(0o1777);
      // WASI default creation modes match Waffle's single-principal defaults: 0700 dirs, 0600 files/sockets.
      const createdDirPath = guest.resolve(run, "default-dir");
      expect(typeof createdDirPath === "object" && createdDirPath.node === undefined).toBe(true);
      const createdDir = guest.create(
        createdDirPath as Exclude<typeof createdDirPath, number>,
        "directory",
      );
      expect(typeof createdDir).toBe("number");
      expect(guest.stat(createdDir as number).mode).toBe(0o700);
      const createdFilePath = guest.resolve(run, "default-file");
      expect(typeof createdFilePath === "object" && createdFilePath.node === undefined).toBe(true);
      const createdFile = guest.create(
        createdFilePath as Exclude<typeof createdFilePath, number>,
        "file",
        true,
      );
      expect(typeof createdFile).toBe("number");
      expect(guest.stat(createdFile as number).mode).toBe(0o600);
      const createdSockPath = guest.resolve(run, "default.sock");
      expect(typeof createdSockPath === "object" && createdSockPath.node === undefined).toBe(true);
      const createdSock = guest.create(
        createdSockPath as Exclude<typeof createdSockPath, number>,
        "socket",
        true,
      );
      expect(typeof createdSock).toBe("number");
      expect(guest.stat(createdSock as number).mode).toBe(0o600);
    } finally {
      guest.dispose();
    }
  } finally {
    await filesystem.dispose();
  }
});
