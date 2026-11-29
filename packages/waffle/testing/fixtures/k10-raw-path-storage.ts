import { PersistentBackend } from "../../fs/persistent.js";
import {
  FilesystemClient,
  FilesystemService,
  createFilesystemConnection,
  createWorkspaceVfs,
} from "../../fs/index.js";
import { decodePathBytes, encodePathBytes, projectLegacyPath } from "../../core/path-bytes.js";
import type { StorageBackend } from "../../fs/storage.js";
import { workspacePublication } from "../../fs/workspace/workspace-protocol.js";
import { exportWorkspaceArchive } from "../../fs/workspace/workspace-export.js";
import { parseWorkspaceArchive, type ArchiveEvent } from "../../fs/workspace/workspace-archive.js";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function openRawSession(storage: StorageBackend) {
  const backend = await PersistentBackend.open(storage, { intervalMs: 0 });
  const service = new FilesystemService(backend);
  const connection = createFilesystemConnection(undefined, workspacePublication);
  service.connect(connection.server);
  const client = new FilesystemClient(connection.client);
  const workspace = createWorkspaceVfs(client);
  return {
    backend,
    service,
    client,
    workspace,
    async close() {
      await workspace.close();
      client.dispose();
      service.dispose();
      await backend.close();
    },
  };
}

/** Real-browser raw-byte pathname persistence, watch, rename, link, mode, and v3 export contract. */
export async function k10RawPathStorageCase(open: () => Promise<StorageBackend>): Promise<void> {
  const raw80 = decodePathBytes(new Uint8Array([0x80]));
  const raw81 = decodePathBytes(new Uint8Array([0x81]));
  const raw82 = decodePathBytes(new Uint8Array([0x82]));
  const fffd = "\ufffd";
  const backslashDir = "dir\\sub";
  const backslashFile = "file\\leaf";
  const migratedName = projectLegacyPath("pre\ud800post");
  const rawTarget = decodePathBytes(new Uint8Array([0x2f, 0x80]));
  const renamedName = decodePathBytes(new Uint8Array([0x83, 0x84]));

  const first = await openRawSession(await open());
  let raw80Ino = 0;
  try {
    const fs = first.client;
    const root = await fs.asyncCall("preopen", ["/"]);
    const watch = await fs.asyncCall("watchOpen", [root, true]);
    assert(typeof watch === "number" && watch > 0, "open recursive watch on root");

    await fs.asyncCall("writeFile", [`/${raw80}`], new TextEncoder().encode("byte-80"));
    await fs.asyncCall("writeFile", [`/${raw81}`], new TextEncoder().encode("byte-81"));
    await fs.asyncCall("writeFile", [`/${fffd}`], new TextEncoder().encode("utf8-fffd"));
    await fs.asyncCall("writeFile", [`/${migratedName}`], new TextEncoder().encode("migrated"));
    await fs.asyncCall("mkdirp", [`/${backslashDir}`]);
    await fs.asyncCall(
      "writeFile",
      [`/${backslashDir}/${backslashFile}`],
      new TextEncoder().encode("backslash-ok"),
    );

    // Feed exact readdir entry names back into resolve/stat/open.
    const listed = await fs.asyncCall("readdir", [root, 0n]);
    const names = listed.map((entry: { name: string }) => entry.name);
    assert(names.includes(raw80), "readdir includes raw 0x80");
    assert(names.includes(raw81), "readdir includes raw 0x81");
    assert(names.includes(fffd), "readdir includes literal U+FFFD");
    assert(names.includes(migratedName), "readdir includes projected legacy name");
    assert(names.includes(backslashDir), "readdir includes literal backslash directory");

    const entry80 = await fs.asyncCall("resolve", [root, raw80]);
    const entry81 = await fs.asyncCall("resolve", [root, raw81]);
    const entryFffd = await fs.asyncCall("resolve", [root, fffd]);
    assert(
      entry80.node !== entry81.node && entry80.node !== entryFffd.node,
      "0x80, 0x81, and U+FFFD stay distinct inodes",
    );
    raw80Ino = entry80.node;

    // Hard link, symlink, rename, and mode on raw-byte paths.
    const hardTarget = await fs.asyncCall("resolve", [root, raw82]);
    assert((await fs.asyncCall("link", [entry80, hardTarget])) === 0, "hard link raw byte path");
    const symTarget = await fs.asyncCall("resolve", [root, "raw-link"]);
    assert((await fs.asyncCall("symlink", [symTarget, rawTarget])) === 0, "symlink raw target");
    assert((await fs.asyncCall("setMode", [entry80.node, 0o640])) === 0, "set mode on raw path");
    const renameFrom = await fs.asyncCall("resolve", [root, raw81]);
    const renameTo = await fs.asyncCall("resolve", [root, renamedName]);
    assert((await fs.asyncCall("rename", [renameFrom, renameTo])) === 0, "rename raw byte path");

    // Verify watch records deliver exact raw bytes without U+FFFD corruption.
    const watchBatch = await fs.asyncCall("watchRead", [watch]);
    const watchNames = watchBatch.events
      .map((event: { name: string | null }) => event.name)
      .filter((name: string | null): name is string => name !== null);
    assert(watchNames.includes(raw80), `watch missed raw 0x80: ${JSON.stringify(watchNames)}`);
    assert(
      watchNames.includes(renamedName),
      `watch missed renamed raw path: ${JSON.stringify(watchNames)}`,
    );
    await fs.asyncCall("watchClose", [watch]);

    // Realpath and probe work on raw-byte paths.
    const real = await fs.asyncCall("realpath", [root, "raw-link", true]);
    assert(real === `/${raw80}`, `realpath through raw symlink returned ${String(real)}`);
    const probed = await fs.asyncCall("probe", [root, ["missing", renamedName], "file", true]);
    assert(probed === 1, `probe raw pathname returned ${String(probed)}`);

    // Exercise 8 KiB publication intent boundary: 4078+4078 ASCII, 4089+4089 UTF-8 Unicode, and
    // 4078+4078 migrated raw-byte moves all fit cleanly inside argumentBytes = 8192.
    const asciiFrom = `/${"a".repeat(4077)}`;
    const asciiTo = `/${"b".repeat(4077)}`;
    await fs.asyncCall("writeFile", [asciiFrom], new TextEncoder().encode("ascii-4078"));
    await fs.asyncCall("move", [asciiFrom, asciiTo]);
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [asciiTo])) === "ascii-4078",
      "4078+4078 ASCII move preserved content",
    );
    await fs.asyncCall("remove", [asciiTo]);

    const unicodeFrom = `/${"中".repeat(1362)}`;
    const unicodeTo = `/${"日".repeat(1362)}`;
    await fs.asyncCall("writeFile", [unicodeFrom], new TextEncoder().encode("unicode-4087"));
    await fs.asyncCall("move", [unicodeFrom, unicodeTo]);
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [unicodeTo])) === "unicode-4087",
      "ordinary Unicode move preserved content",
    );
    await fs.asyncCall("remove", [unicodeTo]);

    const rawFrom = `/${decodePathBytes(new Uint8Array(4077).fill(0x80))}`;
    const rawTo = `/${decodePathBytes(new Uint8Array(4077).fill(0x81))}`;
    await fs.asyncCall("writeFile", [rawFrom], new TextEncoder().encode("raw-4078"));
    await fs.asyncCall("move", [rawFrom, rawTo]);
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [rawTo])) === "raw-4078",
      "4078+4078 migrated raw-byte move preserved content",
    );
    await fs.asyncCall("remove", [rawTo]);

    await fs.asyncCall("flush");
  } finally {
    await first.close();
  }

  // Reopen fresh from real browser IndexedDB / OPFS and verify every byte, inode, link, mode & archive export.
  const reopened = await openRawSession(await open());
  try {
    const fs = reopened.client;
    const root = await fs.asyncCall("preopen", ["/"]);
    const entry80 = await fs.asyncCall("resolve", [root, raw80]);
    const entry82 = await fs.asyncCall("resolve", [root, raw82]);
    const entryRenamed = await fs.asyncCall("resolve", [root, renamedName]);
    const entryFffd = await fs.asyncCall("resolve", [root, fffd]);
    const entrySym = await fs.asyncCall("resolve", [root, "raw-link"]);

    assert(entry80.node === raw80Ino, "raw 0x80 inode survived persistence");
    assert(entry82.node === entry80.node, "hard link to raw 0x80 survived persistence");
    assert(
      (await fs.asyncCall("permissions", [entry80.node])).mode === 0o640,
      "mode on raw 0x80 survived persistence",
    );
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [`/${raw80}`])) === "byte-80",
      "raw 0x80 content survived",
    );
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [`/${renamedName}`])) === "byte-81",
      "renamed raw 0x83 0x84 content survived",
    );
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [`/${fffd}`])) === "utf8-fffd",
      "literal U+FFFD content survived",
    );
    assert(
      new TextDecoder().decode(await fs.asyncCall("readFile", [`/${migratedName}`])) === "migrated",
      "projected legacy name survived",
    );
    assert(
      new TextDecoder().decode(
        await fs.asyncCall("readFile", [`/${backslashDir}/${backslashFile}`]),
      ) === "backslash-ok",
      "literal backslash path survived",
    );
    const linkTarget = await fs.asyncCall("readlink", [entrySym.node]);
    assert(
      sameBytes(encodePathBytes(linkTarget), new Uint8Array([0x2f, 0x80])),
      "raw symlink target bytes survived",
    );
    assert(entryRenamed.node !== entryFffd.node, "distinct raw and U+FFFD inodes after reopen");

    // Export v3 archive from real browser WorkspaceVfs and parse it back cleanly.
    const events: ArchiveEvent[] = [];
    for await (const event of parseWorkspaceArchive(exportWorkspaceArchive(reopened.workspace))) {
      events.push(event);
    }
    assert(
      events[0]?.kind === "manifest" && events[0].manifest.format === "waffle-workspace-archive-v3",
      "exported v3 archive manifest",
    );
    const paths = new Set(
      events
        .filter(
          (event): event is Extract<ArchiveEvent, { kind: "entry" }> => event.kind === "entry",
        )
        .map((event) => event.entry.path),
    );
    assert(paths.has(`/${raw80}`), "archive contains raw 0x80");
    assert(paths.has(`/${renamedName}`), "archive contains renamed raw bytes");
    assert(paths.has(`/${fffd}`), "archive contains U+FFFD");
    assert(paths.has(`/${backslashDir}/${backslashFile}`), "archive contains backslash path");
    assert(events.at(-1)?.kind === "complete", "archive completed with verified summary");
  } finally {
    await reopened.close();
  }
}
