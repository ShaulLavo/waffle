import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { findUnnamedPublicTypes } from "../tooling/public-types.js";

const PACKAGE_ROOT = resolve(import.meta.dir, "..");
const root = manifest.exports["."].types;
const workspaces = manifest.exports["./workspaces"].types;
const testingFilesystem = manifest.exports["./testing/filesystem"].types;
/** Compiling the package twice takes seconds; this only bounds a hang. */
const HANG_CAP_MS = 120_000;

describe("public type closure", () => {
  test(
    "every filesystem and workspaces type a public signature names is exported",
    () => {
      const unnamed = findUnnamedPublicTypes(PACKAGE_ROOT, [
        { source: root, namedFrom: [root], declaredUnder: "vfs" },
        { source: workspaces, namedFrom: [workspaces, root] },
        { source: testingFilesystem, namedFrom: [testingFilesystem, root] },
      ]);
      expect(unnamed).toEqual([]);
    },
    HANG_CAP_MS,
  );

  test(
    "reports unexported types named by parameters, inferred returns and projections",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "waffle-public-types-"));
      try {
        writeFileSync(
          join(dir, "inner.ts"),
          `export interface Hidden { readonly value: number }
export interface Inferred { readonly value: string }
export interface Kept { readonly value: boolean }
export interface Base { readonly kept: Kept; readonly dropped: Dropped }
export interface Dropped { readonly value: null }
export interface Wide { readonly held: Held; readonly skipped: Dropped }
export interface Held { readonly value: boolean }
interface Private { readonly value: number }
export class Owner {
  private secret: Private | undefined;
  take(hidden: Hidden): void { void hidden; void this.secret; }
}
export const make = () => null as unknown as Inferred;
`,
        );
        writeFileSync(
          join(dir, "index.ts"),
          `export { Owner, make } from "./inner.js";
import type { Base, Wide } from "./inner.js";
export type View = Omit<Base, "dropped">;
export interface Narrow extends Pick<Wide, "held"> {}
`,
        );
        const unnamed = findUnnamedPublicTypes(dir, [
          { source: "index.ts", namedFrom: ["index.ts"] },
        ]);
        expect(unnamed.map((found) => found.type).toSorted()).toEqual([
          "Held",
          "Hidden",
          "Inferred",
          "Kept",
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    HANG_CAP_MS,
  );
});
