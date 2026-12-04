import { fileURLToPath } from "node:url";
// Row IDs exactly as the row files declare them: a child `bun test` imports every row file in list
// mode, where `row()` records its ID instead of running. Duplicate IDs are an error.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const relay = fileURLToPath(new URL("../..", import.meta.url));
let cached: string[] | undefined;

/** Every declared row ID, in declaration order, duplicates included. */
export function declaredRowList(): string[] {
  if (cached) return cached;
  const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-ids-"));
  try {
    const file = join(scratch, "ids");
    const child = spawnSync(
      "bun",
      ["test", "conformance/rows", "conformance/browser", "conformance/lab"],
      {
        cwd: relay,
        env: { ...process.env, CONFORMANCE_LIST_IDS: file },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    if (child.status !== 0) throw new Error(`listing row IDs failed: ${child.stderr.slice(-2000)}`);
    cached = readFileSync(file, "utf8").trim().split("\n");
    return cached;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function declaredRows(): Set<string> {
  return new Set(declaredRowList());
}
