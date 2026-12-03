import { expect, test } from "bun:test";
import { declaredRowList, declaredRows } from "./ids.ts";

test("row IDs are unique and exact", () => {
  const list = declaredRowList();
  const duplicates = list.filter((id, index) => list.indexOf(id) !== index);
  expect(duplicates).toEqual([]);
  expect(list.length).toBeGreaterThan(100);
  // A templated declaration does not admit IDs it never emits.
  const rows = declaredRows();
  expect(rows.has("g3.a7-default-concurrent")).toBe(true);
  expect(rows.has("g3.a7-imaginary-concurrent")).toBe(false);
}, 150_000);
