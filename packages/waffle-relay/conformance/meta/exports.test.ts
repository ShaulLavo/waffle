import { fileURLToPath } from "node:url";
// The kept-export check: names that survive the cutover stay importable through the package's own
// export map, under Bun (source) and Node (built dist).
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const KEPT: readonly [string, string][] = [
  ["@waffle-os/relay", "createRelayConnect"],
  ["@waffle-os/relay/node", "createNodeWebSocket"],
  ["@waffle-os/relay/token", "mintRelayToken"],
];

test("kept exports resolve under Bun", async () => {
  for (const [specifier, name] of KEPT)
    expect(typeof (await import(specifier))[name], `${specifier} ${name}`).toBe("function");
});

test("kept exports resolve under Node from the built package", () => {
  const dist = new URL("../../dist/index.js", import.meta.url);
  expect(
    existsSync(dist),
    "build the relay first (bun run --cwd packages/waffle-relay build)",
  ).toBe(true);
  const script = KEPT.map(
    ([specifier, name]) =>
      `if (typeof (await import(${JSON.stringify(specifier)}))[${JSON.stringify(name)}] !== "function") throw new Error(${JSON.stringify(`${specifier} ${name}`)});`,
  ).join("\n");
  execFileSync("node", ["--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    stdio: "pipe",
  });
});
