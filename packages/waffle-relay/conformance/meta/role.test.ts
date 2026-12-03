// One role calculation serves the launcher, result records, the bench report and the paired gate.
// WAFFLE_RELAY_TS_RUNTIME selects the TypeScript server's runtime only: inherited by a native run,
// it must not relabel that run.
import { expect, test } from "bun:test";
import { serverRole } from "../support/role.ts";

test("a native role is native whatever TypeScript runtime the environment carries", () => {
  expect(
    serverRole({ WAFFLE_RELAY_CONFORMANCE_SERVER: "native", WAFFLE_RELAY_TS_RUNTIME: "bun" }),
  ).toEqual({ server: "native", runtime: "native" });
});

test("the TypeScript role takes its runtime from the environment, Node by default", () => {
  expect(serverRole({})).toEqual({ server: "typescript", runtime: "node" });
  expect(serverRole({ WAFFLE_RELAY_TS_RUNTIME: "bun" })).toEqual({
    server: "typescript",
    runtime: "bun",
  });
});

test("an unknown server or runtime is refused", () => {
  expect(() => serverRole({ WAFFLE_RELAY_CONFORMANCE_SERVER: "rust" })).toThrow(TypeError);
  expect(() => serverRole({ WAFFLE_RELAY_TS_RUNTIME: "deno" })).toThrow(TypeError);
});
