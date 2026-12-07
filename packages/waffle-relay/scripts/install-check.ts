import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkKeptExports } from "./kept-exports.ts";

const root = resolve(import.meta.dir, "..");
const temporary =
  process.env.WAFFLE_RELAY_TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir());
const scratch = mkdtempSync(join(temporary, "waffle-relay-install-"));

function install(manager: "npm" | "bun", archive: string, runtime: string): void {
  const cwd = join(scratch, manager);
  mkdirSync(cwd);
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@waffle-os/relay": `file:${archive}`,
        "@waffle-os/runtime": `file:${runtime}`,
      },
    }),
  );
  const args = manager === "npm" ? ["install", "--no-audit", "--no-fund"] : ["install"];
  execFileSync(manager, args, {
    cwd,
    env: {
      ...process.env,
      npm_config_cache: join(scratch, "npm-cache"),
      BUN_INSTALL_CACHE_DIR: join(scratch, "bun-cache"),
    },
    stdio: "inherit",
    timeout: 90_000,
  });
  assert.equal(existsSync(join(cwd, "node_modules/.bin/waffle-relay")), false);
  checkKeptExports(manager === "npm" ? "node" : "bun", cwd);
  console.log(`${manager} install: all relay exports resolved`);
}

try {
  const supplied = process.argv[2];
  const archive = supplied ? resolve(supplied) : join(scratch, "relay.tgz");
  if (!supplied)
    execFileSync("bun", ["pm", "pack", "--filename", archive], { cwd: root, stdio: "inherit" });
  execFileSync("bun", [join(root, "scripts/pack-check.ts"), archive], { stdio: "inherit" });
  const runtime = join(scratch, "runtime.tgz");
  execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", runtime], {
    cwd: resolve(root, "../waffle"),
    stdio: "pipe",
  });
  install("npm", archive, runtime);
  install("bun", archive, runtime);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
