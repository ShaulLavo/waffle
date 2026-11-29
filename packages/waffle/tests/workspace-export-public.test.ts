import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import * as workspaces from "@waffle-os/runtime/workspaces";
import type { WorkspaceExportOptions } from "@waffle-os/runtime/workspaces";
import type { VersionStat } from "@waffle-os/runtime";
import { parseWorkspaceArchive, type ArchiveEvent } from "../fs/workspace/workspace-archive";
import { storeIdentity } from "../fs/storage/file-identity";
import { MemoryBackend } from "../fs/backend";
import { MemFS } from "../fs/memory";
import { publicReadFixture } from "./fixtures/workspace-read";

function publicExporter(): typeof workspaces.exportWorkspaceArchive {
  expect(typeof workspaces.WorkspaceExportError).toBe("function");
  expect(typeof workspaces.WorkspaceArchiveError).toBe("function");
  expect(Reflect.has(workspaces, "importWorkspaceArchive")).toBe(false);
  expect(Reflect.has(workspaces, "ArchiveStagingSink")).toBe(false);
  return workspaces.exportWorkspaceArchive;
}

interface Received {
  bytes: number;
  completed: boolean;
  sawRoot: boolean;
  paths: string[];
}
function recordEvent(event: ArchiveEvent, selected: VersionStat, received: Received): void {
  if (event.kind === "manifest")
    expect(event.manifest.sourceWorkspace).toBe(selected.cut.workspace);
  if (event.kind === "entry") received.paths.push(event.entry.path);
  if (event.kind === "entry" && event.entry.path === "/") {
    received.sawRoot = true;
    expect(event.entry.sourceIdentity).toEqual(storeIdentity(selected, selected.cut.workspace));
  }
  if (event.kind === "data") {
    received.bytes += event.bytes.length;
    expect(event.bytes.length).toBeLessThanOrEqual(65536);
    expect(event.bytes.every((byte) => byte === 91)).toBe(true);
  }
  if (event.kind === "complete") received.completed = true;
}
test("workspace entry streams the real granted root with source identity", async () => {
  const seed = new MemFS();
  seed.writeFile("/file", new Uint8Array(2 * 65536 + 7).fill(91));
  const value = publicReadFixture(new MemoryBackend(seed));
  try {
    const selected = await value.workspace.stat("/");
    if (selected.kind !== "ok") throw new Error(selected.kind);
    const received: Received = { bytes: 0, completed: false, sawRoot: false, paths: [] };
    const options: WorkspaceExportOptions = {
      budget: { maxEntries: 2, maxFileBytes: 2 * 65536 + 7, maxTotalBytes: 2 * 65536 + 7 },
    };
    const stream = publicExporter()(value.workspace, options);
    for await (const event of parseWorkspaceArchive(stream))
      recordEvent(event, selected.value, received);
    expect(received.sawRoot && received.completed).toBe(true);
    expect(received.paths).toEqual(["/", "/file"]);
    expect(received.bytes).toBe(2 * 65536 + 7);
    expect(value.service.resources()).toMatchObject({
      workspaceCursors: 0,
      readerLeases: 0,
      readerOperations: 0,
    });
    expect((await value.workspace.read("/file", { offset: 0, length: 1 })).kind).toBe("ok");
  } finally {
    await value.close();
  }
});

async function stopAtData(stream: AsyncIterable<Uint8Array>): Promise<void> {
  for await (const event of parseWorkspaceArchive(stream)) {
    if (event.kind === "data") break;
  }
}
test("public exporter early return closes its lease but leaves the caller projection usable", async () => {
  const seed = new MemFS();
  seed.writeFile("/file", new Uint8Array(2 * 65536));
  const value = publicReadFixture(new MemoryBackend(seed));
  try {
    await stopAtData(publicExporter()(value.workspace));
    expect(value.service.resources()).toMatchObject({
      workspaceCursors: 0,
      readerLeases: 0,
      readerOperations: 0,
    });
    expect((await value.workspace.stat("/")).kind).toBe("ok");
  } finally {
    await value.close();
  }
});

test("prepared Node workspace entry exposes the bounded exporter", () => {
  const script = `
    import assert from "node:assert/strict";
    import * as workspaces from "@waffle-os/runtime/workspaces";
    import * as fs from "@waffle-os/runtime/adapter/host";
    import { MemFS } from "@waffle-os/runtime/adapter/worker";
    import { parseWorkspaceArchive } from "./dist/fs/workspace/workspace-archive.js";
    assert.equal(typeof workspaces.exportWorkspaceArchive, "function");
    assert.equal("importWorkspaceArchive" in workspaces, false);
    const seed = new MemFS();
    seed.writeFile("/file", new Uint8Array(65537).fill(47));
    const pair = fs.createFilesystemConnection(undefined, { workspace: true });
    const service = new fs.FilesystemService(new fs.MemoryBackend(seed));
    service.connect(pair.server);
    const client = new fs.FilesystemClient(pair.client);
    const workspace = fs.createWorkspaceVfs(client);
    let bytes = 0, complete = false;
    function inspect(event) {
      if (event.kind === "data") {
        assert(event.bytes.length <= 65536);
        assert(event.bytes.every(byte => byte === 47));
        bytes += event.bytes.length;
      }
      if (event.kind === "complete") complete = true;
    }
    try {
      for await (const event of parseWorkspaceArchive(workspaces.exportWorkspaceArchive(workspace))) inspect(event);
      assert.equal(bytes, 65537);
      assert.equal(complete, true);
      assert.equal(service.resources().workspaceCursors, 0);
      assert.equal(service.resources().readerLeases, 0);
    } finally {
      await workspace.close(); client.dispose(); await service.drainForOwner(); service.dispose();
      pair.client.port.close(); pair.server.port.close();
    }
  `;
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow();
});
