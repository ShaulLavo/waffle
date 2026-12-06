import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { checkKeptExports } from "../../scripts/kept-exports.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("kept exports resolve under Bun from source", () => checkKeptExports("bun", root));
test("kept exports resolve under Node from dist", () => checkKeptExports("node", root));
