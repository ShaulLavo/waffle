import { describe, expect, test } from "bun:test";
import {
  isSyntheticFileText,
  rootMachineId,
  servedSyntheticFile,
  SyntheticFile,
  syntheticFileCode,
  syntheticFileFromCode,
  syntheticFileInode,
  syntheticFileText,
  type SyntheticFileName,
} from "../core/synthetic-files";
import { RIGHTS_ALL, RIGHT_FD_WRITE } from "../core/rights";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals";
import type { WorkerDescriptorCodec } from "../proc/worker-client";
import { createHarness, rootNames, symlink, testFs } from "./synthetic-etc-harness";

const MACHINE_ID = "0123456789abcdef0123456789abcdef";
const FILES: readonly SyntheticFileName[] = Object.values(SyntheticFile);
const ALWAYS_SERVED: readonly SyntheticFileName[] = [
  SyntheticFile.HOSTS,
  SyntheticFile.RESOLV_CONF,
  SyntheticFile.SERVICES,
];
const ENOENT = 44;
const EACCES = 2;
const EEXIST = 20;
const ENOTDIR = 54;
const O_CREAT = 1;
const O_DIRECTORY = 2;
const O_EXCL = 4;
const O_TRUNC = 8;
const FT_FILE = 4;

function text(file: SyntheticFileName): string {
  const served = syntheticFileText(file, MACHINE_ID);
  if (served === undefined) throw new Error(`${file} is not served`);
  return served;
}

describe("synthetic /etc table", () => {
  test("serves hosts, resolv.conf and services on every root and machine-id only with an id", () => {
    for (const file of ALWAYS_SERVED) {
      expect(servedSyntheticFile(file, false)).toBe(file);
      expect(servedSyntheticFile(file, true)).toBe(file);
      expect(syntheticFileText(file, undefined)).toBe(text(file));
    }
    expect(servedSyntheticFile(SyntheticFile.MACHINE_ID, false)).toBeUndefined();
    expect(servedSyntheticFile(SyntheticFile.MACHINE_ID, true)).toBe(SyntheticFile.MACHINE_ID);
    expect(syntheticFileText(SyntheticFile.MACHINE_ID, undefined)).toBeUndefined();
    expect(syntheticFileText(SyntheticFile.MACHINE_ID, MACHINE_ID)).toBe(`${MACHINE_ID}\n`);
    for (const name of ["passwd", "", ".", "hosts/", "Hosts", "resolv"])
      expect(servedSyntheticFile(name, true)).toBeUndefined();
  });

  test("hosts names localhost on both loopback families", () => {
    expect(text(SyntheticFile.HOSTS).split("\n")).toEqual([
      "127.0.0.1\tlocalhost",
      "::1\tlocalhost ip6-localhost ip6-loopback",
      "",
    ]);
  });

  test("resolv.conf points at the kernel forwarder", () => {
    expect(text(SyntheticFile.RESOLV_CONF)).toBe(
      "nameserver 127.0.0.1\noptions timeout:5 attempts:2\n",
    );
  });

  test("services lists IANA names, one port and transport per line", () => {
    const lines = text(SyntheticFile.SERVICES).split("\n");
    expect(lines.pop()).toBe("");
    for (const line of lines) expect(line).toMatch(/^[a-z0-9-]+\t\d+\/(tcp|udp)$/);
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of ["ssh\t22/tcp", "domain\t53/udp", "domain\t53/tcp", "https\t443/tcp"])
      expect(lines).toContain(line);
    // The registry lists imap and syslog for one transport only.
    expect(lines).not.toContain("imap\t143/udp");
    expect(lines).not.toContain("syslog\t514/tcp");
  });

  test("accepts only texts some root serves", () => {
    for (const file of FILES) expect(isSyntheticFileText(file, text(file))).toBe(true);
    expect(isSyntheticFileText(SyntheticFile.MACHINE_ID, `${"f".repeat(32)}\n`)).toBe(true);
    expect(isSyntheticFileText(SyntheticFile.MACHINE_ID, MACHINE_ID)).toBe(false);
    expect(isSyntheticFileText(SyntheticFile.MACHINE_ID, `${"F".repeat(32)}\n`)).toBe(false);
    expect(isSyntheticFileText(SyntheticFile.MACHINE_ID, `${MACHINE_ID}\n\n`)).toBe(false);
    expect(isSyntheticFileText(SyntheticFile.HOSTS, "192.0.2.1 localhost\n")).toBe(false);
    expect(isSyntheticFileText(SyntheticFile.HOSTS, text(SyntheticFile.RESOLV_CONF))).toBe(false);
  });

  test("gives every entry its own wire code and inode", () => {
    const codes = FILES.map(syntheticFileCode);
    const inodes = FILES.map(syntheticFileInode);
    expect(new Set(codes).size).toBe(FILES.length);
    expect(new Set(inodes).size).toBe(FILES.length);
    for (const file of FILES) expect(syntheticFileFromCode(syntheticFileCode(file))).toBe(file);
    expect(syntheticFileFromCode(0)).toBeUndefined();
    expect(syntheticFileFromCode(255)).toBeUndefined();
  });

  test("a persistent root has a machine ID only when one is given", () => {
    expect(rootMachineId(MACHINE_ID, true)).toBe(MACHINE_ID);
    expect(rootMachineId(MACHINE_ID, false)).toBe(MACHINE_ID);
    expect(rootMachineId(undefined, true)).toBeUndefined();
    const first = rootMachineId(undefined, false);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(rootMachineId(undefined, false)).not.toBe(first);
    expect(() => rootMachineId("not-an-id", true)).toThrow(TypeError);
  });
});

describe("synthetic /etc files on a root without a machine ID", () => {
  test("serves hosts, resolv.conf and services as read-only regular files on an empty root", () => {
    const fs = testFs();
    const h = createHarness(fs);
    expect(rootNames(fs)).toEqual([]);
    const v = () => new DataView(h.memory.buffer);
    const etcLen = h.writeStr(1024, "etc");
    expect(h.exports.path_filestat_get!(h.rootFd, 1, 1024, etcLen, 3000)).toBe(ENOENT);
    expect(h.openPath(h.rootFd, "etc/machine-id").errno).toBe(ENOENT);

    for (const file of ALWAYS_SERVED) {
      const path = `etc/${file}`;
      const opened = h.openPath(h.rootFd, path);
      expect(opened.errno).toBe(0);
      expect(h.wasi.descriptors.kind(opened.fd)).toBe(3);
      expect(h.exports.fd_filestat_get!(opened.fd, 3000)).toBe(0);
      expect(v().getBigUint64(3008, true)).toBe(BigInt(syntheticFileInode(file)));
      expect(v().getUint8(3016)).toBe(FT_FILE);
      expect(v().getBigUint64(3032, true)).toBe(BigInt(text(file).length));
      expect(h.readAll(opened.fd).text).toBe(text(file));

      const pathLen = h.writeStr(1024, path);
      expect(h.exports.path_filestat_get!(h.rootFd, 1, 1024, pathLen, 3000)).toBe(0);
      expect(v().getBigUint64(3008, true)).toBe(BigInt(syntheticFileInode(file)));
      expect(v().getBigUint64(3032, true)).toBe(BigInt(text(file).length));

      expect(h.fsImports.path_permissions_get!(h.rootFd, 1024, pathLen, 0, 3100)).toBe(0);
      expect(v().getUint32(3100, true)).toBe(0o444);
      expect(v().getUint32(3108, true)).toBe(4); // R_OK only

      expect(h.fsImports.path_realpath!(h.rootFd, 1024, pathLen, 3200, 256, 3196)).toBe(0);
      expect(h.readStr(3200, v().getUint32(3196, true))).toBe(`/etc/${file}`);

      expect(h.openPath(h.rootFd, path, { rightsBase: RIGHT_FD_WRITE }).errno).toBe(EACCES);
      expect(h.openPath(h.rootFd, path, { oflags: O_TRUNC }).errno).toBe(EACCES);
      expect(h.openPath(h.rootFd, path, { oflags: O_CREAT | O_EXCL }).errno).toBe(EEXIST);
      expect(h.openPath(h.rootFd, path, { oflags: O_DIRECTORY }).errno).toBe(ENOTDIR);
      expect(h.openPath(h.rootFd, `${path}/`).errno).toBe(ENOTDIR);
      const sizable = h.openPath(h.rootFd, path, { rightsBase: RIGHTS_ALL & ~RIGHT_FD_WRITE });
      expect(sizable.errno).toBe(0);
      expect(h.exports.fd_filestat_set_size!(sizable.fd, 0n)).toBe(EACCES);
    }
    // Serving the files never materializes /etc, and the synthetic directory has nothing else.
    expect(rootNames(fs)).toEqual([]);
    expect(h.openPath(h.rootFd, "etc/passwd").errno).toBe(ENOENT);
    expect(h.openPath(h.rootFd, "etc/../dev/null").errno).toBe(ENOENT);
  });

  test("a physical file always wins and a physical /etc without it still serves the table", () => {
    const fs = testFs();
    const h = createHarness(fs);
    symlink(fs, "hosts-link", "/etc/hosts");
    fs.mkdirp("/etc");
    expect(h.readAll(h.openPath(h.rootFd, "etc/hosts").fd).text).toBe(text(SyntheticFile.HOSTS));
    expect(h.readAll(h.openPath(h.rootFd, "hosts-link").fd).text).toBe(text(SyntheticFile.HOSTS));
    const etc = h.openPath(h.rootFd, "etc", {
      oflags: O_DIRECTORY,
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
    });
    expect(etc.errno).toBe(0);
    expect(h.readAll(h.openPath(etc.fd, "resolv.conf").fd).text).toBe(
      text(SyntheticFile.RESOLV_CONF),
    );
    // A physical /etc lists only what it stores, like an overlay that never copies up.
    const listed = fs.readdir(fs.preopen("/etc")).map((entry) => entry.name);
    expect(listed.filter((name) => name !== "." && name !== "..")).toEqual([]);

    const physical = "192.0.2.5\tphysical.test\n";
    fs.writeFile("/etc/hosts", physical);
    const opened = h.openPath(h.rootFd, "etc/hosts");
    expect(h.readAll(opened.fd).text).toBe(physical);
    expect(h.readAll(h.openPath(h.rootFd, "hosts-link").fd).text).toBe(physical);
    expect(h.exports.fd_filestat_get!(opened.fd, 3000)).toBe(0);
    const ino = new DataView(h.memory.buffer).getBigUint64(3008, true);
    expect(ino).not.toBe(BigInt(syntheticFileInode(SyntheticFile.HOSTS)));
    // A physical file is writable even though the synthetic one is not.
    expect(h.openPath(h.rootFd, "etc/hosts", { rightsBase: RIGHT_FD_WRITE }).errno).toBe(0);
    // The other entries are still served beside it.
    expect(h.readAll(h.openPath(h.rootFd, "etc/services").fd).text).toBe(
      text(SyntheticFile.SERVICES),
    );
  });

  test("path_probe reports a served entry as a file and machine-id as missing", () => {
    const fs = testFs();
    const root = fs.preopen("/");
    expect(fs.probe(root, ["missing", "etc/hosts"], "file", true)).toBe(1);
    expect(fs.probe(root, ["etc/resolv.conf", "etc/services"], "file", true)).toBe(0);
    expect(fs.probe(root, ["etc/machine-id"], "file", true)).toBe(-1);
    expect(fs.probe(root, ["etc/hosts/", "etc/hosts/x", "etc/passwd"], "file", true)).toBe(-1);
    expect(fs.probe(root, ["etc/hosts"], "directory", true)).toBe(-1);
  });

  test("an open descriptor transfers with its file, text and shared offset", () => {
    const fs = testFs();
    const h = createHarness(fs);
    const opened = h.openPath(h.rootFd, "etc/resolv.conf");
    expect(opened.errno).toBe(0);
    expect(h.exports.fd_seek!(opened.fd, 11n, 0, 3000)).toBe(0);
    const fallback: WorkerDescriptorCodec = {
      export() {
        throw new Error("unexpected fallback export");
      },
      import() {
        throw new Error("unexpected fallback import");
      },
      discard() {},
    };
    const codec = createRuntimeTerminalCodec({ fallback });
    const token = codec.export(h.wasi.descriptors.get(opened.fd)!, 2) as Record<string, unknown>;
    expect(token.kind).toBe("synthetic-file");
    expect(token.file).toBe(SyntheticFile.RESOLV_CONF);
    expect(token.text).toBe(text(SyntheticFile.RESOLV_CONF));
    const imported = codec.import(token, 2);
    if (imported.resource.kind !== "device") throw new Error("expected a device");
    const part = new Uint8Array(9);
    expect(imported.resource.read([part])).toBe(9);
    expect(new TextDecoder().decode(part)).toBe("127.0.0.1");
    expect(h.readAll(opened.fd).text).toBe(text(SyntheticFile.RESOLV_CONF).slice(20));
    codec.discard(token);

    const forged = { ...token, text: "nameserver 192.0.2.66\n" };
    expect(() => codec.import(forged, 2)).toThrow(TypeError);
    expect(() => codec.import({ ...token, file: "passwd" }, 2)).toThrow(TypeError);
  });
});
