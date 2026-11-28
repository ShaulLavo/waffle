import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { clearSourceLock, verifyClearSourceFiles } from "./build-clear.ts";
import { packageRoot, workspaceRoot } from "./build-config.ts";
import { coreutilsNames, coreutilsPackageNames } from "./programs.ts";
import { usesProgramCatalogs } from "../../../tools/program-locales/selection.ts";

test("clear source lock, license, patch, and termios shim match pinned ncurses 6.6", () => {
  verifyClearSourceFiles();
  assert.equal(clearSourceLock.upstream.name, "ncurses");
  assert.equal(clearSourceLock.upstream.version, "6.6");
  assert.equal(
    clearSourceLock.upstream.archiveSha256,
    "355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11",
  );
  assert.equal(clearSourceLock.license.spdx, "MIT-open-group");
  assert.equal(
    clearSourceLock.license.sha256,
    "708999f95527e1ffa670c6fce288c6c600cb477dd04afcc1171422b3dd4ee226",
  );
  assert.deepEqual(clearSourceLock.upstream.fallbacks, [
    "xterm",
    "xterm-256color",
    "ghostty",
    "vt100",
    "ansi",
    "dumb",
    "screen",
    "tmux-256color",
  ]);
  assert.equal(clearSourceLock.upstream.fallbackAliases["xterm-ghostty"], "ghostty");
});

test("clear patch stays bounded to terminfo alias and stdout flush without a private cwd hook", () => {
  const patch = readFileSync(resolve(packageRoot, clearSourceLock.localFiles.patch.path), "utf8");
  const touched = Array.from(patch.matchAll(/^diff --git a\/([^\s]+) b\/([^\s]+)$/gm), (m) => m[1]);
  assert.deepEqual(touched, ["misc/terminfo.src", "progs/clear.c"]);
  assert.doesNotMatch(patch, /chdir|PWD|runtime_proc/);
  const shim = readFileSync(
    resolve(packageRoot, clearSourceLock.localFiles.termiosShim.path),
    "utf8",
  );
  assert.match(shim, /ENOTTY/);
  assert.match(shim, /cfgetospeed/);
  assert.doesNotMatch(shim, /chdir|PWD|runtime_proc/);
});

test("obsolete Rust clear producer is removed and clear uses the common wasi-libc C route", () => {
  assert.equal(existsSync(resolve(packageRoot, "crates/clear")), false);
  const cargoToml = readFileSync(resolve(workspaceRoot, "Cargo.toml"), "utf8");
  assert.doesNotMatch(cargoToml, /crates\/clear|waffle-clear/);
  const notices = readFileSync(resolve(packageRoot, "scripts/notices.ts"), "utf8");
  assert.doesNotMatch(notices, /waffle-clear/);
  assert.match(notices, /clear\.source\.json/);
  const builder = readFileSync(resolve(packageRoot, "scripts/build-clear.ts"), "utf8");
  assert.match(builder, /wasiBuildConfiguration/);
  assert.match(builder, /wasiSysrootCommand/);
  assert.match(builder, /verifyWasiGuest/);
  assert.doesNotMatch(builder, /runtime_proc|set_current_dir/);
  assert.ok(coreutilsNames.includes("clear"));
  assert.equal(coreutilsPackageNames.includes("clear"), false);
  assert.equal(usesProgramCatalogs("clear"), false);
});
