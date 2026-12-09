import { execFileSync } from "node:child_process";

const exports = {
  "@waffle-os/relay": ["RelayConnectError", "createRelayConnect"],
  "@waffle-os/relay/node": ["createNodeFetch", "createNodeWebSocket"],
  "@waffle-os/relay/token": ["mintRelayToken"],
};

export function checkKeptExports(runtime: "bun" | "node", cwd: string): void {
  const extension = runtime === "bun" ? ".ts" : ".js";
  const script = `
    import assert from "node:assert/strict";
    for (const [specifier, expected] of Object.entries(${JSON.stringify(exports)})) {
      assert.ok(import.meta.resolve(specifier).endsWith(${JSON.stringify(extension)}), specifier);
      const entry = await import(specifier);
      assert.deepEqual(Object.keys(entry).sort(), expected, specifier);
      for (const name of expected) assert.equal(typeof entry[name], "function", name);
    }
  `;
  execFileSync(runtime, ["--input-type=module", "--eval", script], {
    cwd,
    stdio: "pipe",
    timeout: 10_000,
  });
}
