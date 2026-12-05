import { expect, test } from "bun:test";
import { sizeTable } from "../tooling/artifact-sizes.ts";

const rows = (table: string) => table.split("\n").slice(4);

test("a row only the head measures is new, not growth from zero", () => {
  const base = new Map([["procGzip", 100]]);
  const head = new Map([
    ["procGzip", 90],
    ["firstSpawnGzip", 134_510],
  ]);
  expect(rows(sizeTable(head, base))).toEqual([
    "| procGzip | 100 | 90 | -10 |",
    "| firstSpawnGzip | — | 134510 | new |",
  ]);
});

test("a row only the base measures is removed, not a shrink to zero", () => {
  const base = new Map([
    ["procGzip", 100],
    ["oldGzip", 50],
  ]);
  const head = new Map([["procGzip", 120]]);
  expect(rows(sizeTable(head, base))).toEqual([
    "| procGzip | 100 | 120 | +20 |",
    "| oldGzip | 50 | — | removed |",
  ]);
});

test("without a base the table lists the head's sizes", () => {
  expect(
    sizeTable(new Map([["procGzip", 90]]))
      .split("\n")
      .slice(2),
  ).toEqual(["| Artifact | Bytes |", "| --- | ---: |", "| procGzip | 90 |"]);
});
