import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function installStorageBudget(root: string): Promise<void> {
  const testing = join(root, "testing");
  await mkdir(testing, { recursive: true });
  const source = resolve(import.meta.dir, "../testing/storage-run-budget.ts");
  await writeFile(
    join(testing, "storage-run-budget.ts"),
    `export * from ${JSON.stringify(source)};\n`,
  );
}
