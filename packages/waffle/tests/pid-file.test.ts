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

test("a wait that first reads an empty pid file returns the pid written later", async () => {
  const root = mkdtempSync(join(tmpdir(), "pid-file-"));
  try {
    const path = join(root, "pid");
    writeFileSync(path, "");
    // The first read happens synchronously inside the call, before the pid is written.
    const pending = waitForPidFile(path, 5000);
    writeFileSync(path, "4321");
    expect(await pending).toBe(4321);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
