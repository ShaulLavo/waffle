import { expect, test } from "bun:test";
import { encodePathBytes } from "../core/path-bytes.js";
import { VfsEngine } from "../vfs/engine.js";
import { namesVirtualMachineId } from "../vfs/machine-id-path.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER } from "../vfs/types.js";

test("virtual machine-id requires exact path bytes", async () => {
  const budget = new TmpfsBudget(1 << 20);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const driver = new TmpfsDriver({ volumeId: "machine-id-bytes", budget, rootMode: 0o755 });
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  const root = await engine.openRoot("/");
  const scope = { caller: ROOT_CALLER, rooted: true };
  const matches = (path: string) => namesVirtualMachineId(engine, encodePathBytes(path), scope);

  expect(await matches("/etc/machine-id")).toBe(true);
  expect(await matches("\ufeff/etc/machine-id")).toBe(false);
  await root.symlink("\ufeff/etc/machine-id", "bom-link");
  expect(await matches("/bom-link")).toBe(false);
  await root.mkdir("etc");
  expect(await matches("/etc/machine-id")).toBe(true);
  expect(await matches("/etc/\ufeffmachine-id")).toBe(false);
});
