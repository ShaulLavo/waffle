import { expect, test } from "bun:test";
import { encodePathBytes } from "../core/path-bytes.js";
import { VfsEngine } from "../vfs/engine.js";
import { namesSyntheticFile } from "../vfs/synthetic-file-path.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER } from "../vfs/types.js";

test("virtual machine-id requires exact path bytes", async () => {
  const budget = new TmpfsBudget(1 << 20);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const driver = new TmpfsDriver({ volumeId: "machine-id-bytes", budget, rootMode: 0o755 });
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  const root = await engine.openRoot("/");
  const scope = { caller: ROOT_CALLER, rooted: true };
  const matches = (path: string) => namesSyntheticFile(engine, encodePathBytes(path), scope, true);

  expect(await matches("/etc/machine-id")).toBe(true);
  expect(await matches("\ufeff/etc/machine-id")).toBe(false);
  await root.symlink("\ufeff/etc/machine-id", "bom-link");
  expect(await matches("/bom-link")).toBe(false);
  await root.mkdir("etc");
  expect(await matches("/etc/machine-id")).toBe(true);
  expect(await matches("/etc/\ufeffmachine-id")).toBe(false);
});

test("synthetic /etc names follow the table and yield to a physical file", async () => {
  const budget = new TmpfsBudget(1 << 20);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const driver = new TmpfsDriver({ volumeId: "synthetic-etc-names", budget, rootMode: 0o755 });
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  const root = await engine.openRoot("/");
  const scope = { caller: ROOT_CALLER, rooted: true };
  const matches = (path: string) => namesSyntheticFile(engine, encodePathBytes(path), scope, false);

  expect(await matches("/etc/hosts")).toBe(true);
  expect(await matches("/etc/resolv.conf")).toBe(true);
  expect(await matches("/etc/services")).toBe(true);
  expect(await matches("/etc/machine-id")).toBe(false);
  expect(await matches("/etc/passwd")).toBe(false);
  await root.mkdir("etc");
  const hosts = await root.open("etc/hosts", { access: "readwrite", create: true, mode: 0o644 });
  await hosts.close();
  expect(await matches("/etc/hosts")).toBe(false);
  expect(await matches("/etc/services")).toBe(true);
});
