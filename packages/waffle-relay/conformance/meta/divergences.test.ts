// Every divergence names an existing row, both results and the first enforcing slice. The list must
// be empty at S7, when the TypeScript server is deleted.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { declaredRows, rowExists } from "./ids.ts";

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

test("divergences name existing rows, both results and an enforcing slice", () => {
  const { divergences } = read("divergences.json");
  const { slices, currentSlice } = read("retired.json");
  const rows = declaredRows();
  const ids = new Set<string>();
  for (const entry of divergences) {
    expect(rowExists(rows, entry.row), `${entry.row} is not a declared row`).toBe(true);
    const key = `${entry.row}/${entry.runtime ?? "any"}`;
    expect(ids.has(key), `${key} listed twice`).toBe(false);
    ids.add(key);
    if (entry.runtime) expect(["node", "bun"]).toContain(entry.runtime);
    expect(entry.server).toBe("typescript");
    for (const field of ["summary", "typescript", "native"])
      expect(entry[field].length, `${entry.row}.${field}`).toBeGreaterThan(0);
    expect(slices.indexOf(entry.enforcedFrom), `${entry.row}.enforcedFrom`).toBeGreaterThan(0);
  }
  if (currentSlice === "S7") expect(divergences).toEqual([]);
});
