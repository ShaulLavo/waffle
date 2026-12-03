import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPidFile, waitForPidFile } from "./pid-file.ts";

test("a pid file yields only a complete process id above 1", () => {
  const root = mkdtempSync(join(tmpdir(), "pid-file-"));
  try {
    const path = join(root, "pid");
    expect(readPidFile(path)).toBeUndefined();
    for (const text of ["", "\n", "0", "-0", "1", "-7", "12.5", "abc"]) {
      writeFileSync(path, text);
      expect(readPidFile(path)).toBeUndefined();
    }
    writeFileSync(path, "4321\n");
    expect(readPidFile(path)).toBe(4321);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("waiting for a pid file times out while it stays empty", async () => {
  const root = mkdtempSync(join(tmpdir(), "pid-file-"));
  try {
    const path = join(root, "pid");
    writeFileSync(path, "");
    await expect(waitForPidFile(path, 50)).rejects.toThrow(`no process id in ${path}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reader racing a writer never sees pid 0", async () => {
  const root = mkdtempSync(join(tmpdir(), "pid-file-"));
  const count = 2000;
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const {writeFileSync} = require("node:fs"); for (let i = 0; i < ${count}; i++) writeFileSync(${JSON.stringify(root)} + "/" + i, String(process.pid));`,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  try {
    for (let i = 0; i < count; i++)
      expect(await waitForPidFile(join(root, String(i)), 10_000)).toBe(writer.pid);
    expect(await writer.exited).toBe(0);
  } finally {
    writer.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
