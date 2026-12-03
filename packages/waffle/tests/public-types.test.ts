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
    "root VFS, workspaces and testing filesystem signatures name only exported types",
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
    "reports unexported types named by parameters, inferred returns and projected members",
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
export interface Box<T> {
  readonly value: T;
  readonly list: readonly T[];
  readonly record: { readonly inner: T };
  open(options: T): Promise<T>;
  readonly pair: readonly [T, MessagePort];
  readonly map: Record<string, T>;
  readonly later?: Promise<T> | null;
  readonly omitted: Dropped;
}
export interface InTuple { readonly value: number }
export interface InRecord { readonly value: number }
export interface InOptional { readonly value: number }
export interface Entries<T> { [key: string]: T }
export interface Slots<T> { [slot: number]: T; readonly internal: Dropped }
export interface InStringIndex { readonly value: number }
export interface InNumberIndex { readonly value: number }
export type DeclaredIndexId = string;
export interface DeclaredIndex { [key: string]: DeclaredIndexId }
export type FieldId = string;
export type ListId = string;
export type IndexId = string;
export type BaseId = string;
export type UnusedId = string;
export interface Versioned<T, U> {
  readonly version: T;
  readonly list: readonly T[];
  readonly unused: U;
}
export interface InField { readonly value: number }
export interface InArray { readonly value: number }
export interface InLiteral { readonly value: number }
export interface InMethod { readonly value: number }
export interface InHeritage { readonly value: number }
export interface InAlias { readonly value: number }
export interface Boxed extends Box<InHeritage> {}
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
import type { Base, Box, Boxed, InAlias, InArray, InField, InLiteral, InMethod, InOptional, InRecord, InTuple, Wide, Entries, Slots, InStringIndex, InNumberIndex, DeclaredIndex, FieldId, ListId, IndexId, BaseId, UnusedId, Versioned } from "./inner.js";
type Through<T> = Pick<Box<T>, "value">;
export type Field = Pick<Box<InField>, "value">;
export type List = Pick<Box<InArray>, "list">;
export type Literal = Pick<Box<InLiteral>, "record">;
export interface Method extends Pick<Box<InMethod>, "open"> {}
export type Inherited = Pick<Boxed, "value">;
export type Aliased = Through<InAlias>;
export type Tupled = Pick<Box<InTuple>, "pair">;
export type Recorded = Pick<Box<InRecord>, "map">;
export type Optional = Pick<Box<InOptional>, "later">;
export type StringIndexed = Pick<Entries<InStringIndex>, string>;
export type NumberIndexed = Omit<Slots<InNumberIndex>, "internal">;
export type Declared = Pick<DeclaredIndex, string>;
export type PlainField = Pick<Versioned<FieldId, UnusedId>, "version">;
export type PlainList = Pick<Versioned<ListId, UnusedId>, "list">;
export type PlainIndex = Pick<Entries<IndexId>, string>;
export interface PlainBase extends Omit<Versioned<BaseId, UnusedId>, "list" | "unused"> {}
export type View = Omit<Base, "dropped">;
export interface Narrow extends Pick<Wide, "held"> {}
`,
        );
        const unnamed = findUnnamedPublicTypes(dir, [
          { source: "index.ts", namedFrom: ["index.ts"] },
        ]);
        expect(unnamed.map((found) => found.type).toSorted()).toEqual([
          "BaseId",
          "DeclaredIndexId",
          "FieldId",
          "Held",
          "Hidden",
          "InAlias",
          "InArray",
          "InField",
          "InHeritage",
          "InLiteral",
          "InMethod",
          "InNumberIndex",
          "InOptional",
          "InRecord",
          "InStringIndex",
          "InTuple",
          "IndexId",
          "Inferred",
          "Kept",
          "ListId",
          "Through",
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    HANG_CAP_MS,
  );
});
