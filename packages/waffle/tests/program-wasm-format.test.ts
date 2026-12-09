import { expect, test } from "bun:test";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const runtimeSource = fileURLToPath(new URL("../memory/wasm-format.ts", import.meta.url));
const toolsSource = fileURLToPath(new URL("../../../tools/wasm-format.ts", import.meta.url));
const stagedSource = fileURLToPath(new URL("../tooling/program/wasm-format.ts", import.meta.url));

test("the program tools share the runtime's wasm-format module instead of a copy", () => {
  expect(lstatSync(toolsSource).isSymbolicLink()).toBe(true);
  expect(realpathSync(toolsSource)).toBe(realpathSync(runtimeSource));
});

test("the staged program tools carry the runtime wasm-format bytes", () => {
  expect(readFileSync(stagedSource)).toEqual(readFileSync(runtimeSource));
});
