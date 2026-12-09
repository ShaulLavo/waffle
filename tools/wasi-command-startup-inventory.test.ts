import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  WASI_COMMAND_STARTUP_INVENTORY,
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
  type WasiCommandStartupRoute,
} from "./wasi-command-startup-inventory.ts";
import { guestFixture } from "../packages/waffle/tooling/vfs-guest.ts";

const repoRoot = resolve(import.meta.dirname, "..");

test("startup inventory covers every workspace package and matches live sources", () => {
  verifyWasiCommandStartupInventory(repoRoot);
  const byId = new Map(WASI_COMMAND_STARTUP_INVENTORY.map((route) => [route.id, route]));
  assert.equal(byId.get("git-js-interpreter")?.status, "non-wasi-runtime");
  assert.equal(byId.get("waffle-vfs-benchmark-guest")?.status, "standalone-stock-wasi");
  assert.equal(byId.get("waffle-reactor-cwd-control")?.status, "standalone-stock-wasi");
  assert.equal(byId.get("waffle-proof-c-command-cwd")?.status, "shared-crt");
  assert.equal(byId.get("waffle-proof-rust-command-cwd")?.status, "shared-crt");
  const tarRoute = byId.get("tar-libarchive-c");
  assert.equal(tarRoute?.producer, "c-command");
  assert.equal(tarRoute?.status, "shared-crt");
  if (tarRoute?.status === "shared-crt") {
    assert.equal(tarRoute.linkedAdmission, "waffle-command-cwd.o");
  }
  const gitWasiRoute = byId.get("git-wasi-upstream-c");
  assert.equal(gitWasiRoute?.producer, "c-command");
  assert.equal(gitWasiRoute?.status, "shared-crt");
  if (gitWasiRoute?.status === "shared-crt") {
    assert.equal(gitWasiRoute.linkedAdmission, "waffle-command-cwd.o");
  }
  assert.equal(byId.get("coreutils-utilities-crate-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-file-ops-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-ls-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-sort-uniq-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-which-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-env-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-checksums-crate-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-cut-crate-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-wc-crate-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-date-crate-rust")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-clear-ncurses-c")?.producer, "c-command");
  assert.equal(byId.get("coreutils-clear-ncurses-c")?.status, "shared-crt");
  assert.equal(byId.get("coreutils-stateless-crates-rust")?.status, "shared-crt");
  assert.deepEqual(byId.get("coreutils-stateless-crates-rust")?.commands, ["echo", "tr"]);
  for (const draftId of [
    "coreutils-tee-crate-rust",
    "coreutils-sleep-crate-rust",
    "coreutils-du-crate-rust",
    "coreutils-df-probe-rust",
  ]) {
    assert.equal(byId.get(draftId)?.status, "blocked-source-draft", draftId);
  }
  assert.deepEqual(
    WASI_COMMAND_STARTUP_INVENTORY.filter(
      (route) => route.packageName === "coreutils" && route.status === "pending-cutover",
    ),
    [],
    "no coreutils route should remain silently pending-cutover",
  );
  assert.equal(byId.get("jq-upstream-c")?.producer, "c-command");
  assert.equal(byId.get("jq-upstream-c")?.status, "shared-crt");
  assert.equal(byId.get("grep-freebsd-c")?.status, "shared-crt");
  assert.equal(byId.get("awk-onetrueawk-c")?.status, "shared-crt");
  assert.equal(byId.get("diffutils-gnu-c")?.status, "shared-crt");
  assert.equal(byId.get("python-cpython-c")?.status, "shared-crt");
  assert.equal(byId.get("findutils-find-rust")?.status, "shared-crt");
  assert.equal(byId.get("findutils-xargs-rust")?.status, "shared-crt");
  assert.equal(byId.get("sed-uutils-rust")?.status, "shared-crt");
  assert.equal(byId.get("ripgrep-rust")?.status, "shared-crt");
});

test("inventory rejects a shared-crt route that retains a redundant per-program cwd adapter", () => {
  const parent = resolve(repoRoot, ".build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-inventory-test-"));
  try {
    mkdirSync(resolve(root, "packages/sample"), { recursive: true });
    writeFileSync(resolve(root, "packages/sample/build.ts"), "export {};\n");
    writeFileSync(
      resolve(root, "packages/sample/main.c"),
      '__attribute__((import_module("runtime_proc"), import_name("cwd"))) extern int cwd(char *, unsigned);\n',
    );
    const routes: readonly WasiCommandStartupRoute[] = [
      {
        id: "sample-c",
        packageName: "sample",
        producer: "c-command",
        commands: ["sample"],
        buildRoute: "packages/sample/build.ts",
        status: "shared-crt",
        linkedAdmission: "waffle-command-cwd.o",
        sourceFiles: ["packages/sample/main.c"],
        note: "negative control",
      },
    ];
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, routes),
      /redundant per-program C runtime_proc\.cwd import/,
    );
    writeFileSync(
      resolve(root, "packages/sample/main.rs"),
      '#[link(wasm_import_module = "runtime_proc")]\nunsafe extern "C" { fn cwd(p: *mut u8, n: usize) -> i32; }\n',
    );
    const rustCwdRoutes: readonly WasiCommandStartupRoute[] = [
      {
        id: "sample-rust-cwd",
        packageName: "sample",
        producer: "rust-command",
        commands: ["sample"],
        buildRoute: "packages/sample/build.ts",
        status: "shared-crt",
        linkedAdmission: "waffle-command-cwd.o",
        sourceFiles: ["packages/sample/main.rs"],
        note: "negative control",
      },
    ];
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, rustCwdRoutes),
      /redundant per-program Rust runtime_proc\.cwd import/,
    );
    writeFileSync(
      resolve(root, "packages/sample/main.rs"),
      'fn main() { if let Ok(p) = std::env::var("PWD") { let _ = std::env::set_current_dir(p); } }\n',
    );
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, rustCwdRoutes),
      /redundant per-program Rust PWD set_current_dir adapter/,
    );
    writeFileSync(
      resolve(root, "packages/sample/main.rs"),
      '#[link(wasm_import_module = "runtime_proc")]\nunsafe extern "C" { fn pipe(output: *mut u8) -> i32; }\n',
    );
    verifyWasiCommandStartupInventory(root, rustCwdRoutes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inventory rejects stale pending-cutover evidence and uninventoried packages", () => {
  const parent = resolve(repoRoot, ".build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-inventory-stale-"));
  try {
    mkdirSync(resolve(root, "packages/alpha"), { recursive: true });
    mkdirSync(resolve(root, "packages/beta"), { recursive: true });
    writeFileSync(resolve(root, "packages/alpha/main.rs"), "fn main() {}\n");
    const stale: readonly WasiCommandStartupRoute[] = [
      {
        id: "alpha",
        packageName: "alpha",
        producer: "rust-command",
        commands: ["alpha"],
        buildRoute: "packages/alpha/main.rs",
        status: "pending-cutover",
        legacyAdapter: "legacy-pwd-adapter",
        legacyEvidence: [
          {
            file: "packages/alpha/main.rs",
            pattern: /std::env::var\("PWD"\)/,
            description: "PWD read",
          },
        ],
        cutoverNote: "negative control",
      },
    ];
    assert.throws(() => verifyWasiCommandStartupInventory(root, stale), /stale inventory entry/);

    const missingPackage: readonly WasiCommandStartupRoute[] = [
      {
        id: "alpha",
        packageName: "alpha",
        producer: "host-command",
        commands: ["alpha"],
        buildRoute: "packages/alpha/main.rs",
        status: "non-wasi-runtime",
        reason: "fixture",
      },
    ];
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, missingPackage),
      /packages\/beta is missing/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inventory stock route admits the actual VFS benchmark guest and rejects runtime_proc.cwd", () => {
  const parent = resolve(repoRoot, ".build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-inventory-vfs-"));
  try {
    const vfsPath = resolve(root, "vfs-guest.wasm");
    writeFileSync(vfsPath, guestFixture());
    verifyLinkedInventoryArtifacts([{ routeId: "waffle-vfs-benchmark-guest", wasmPath: vfsPath }]);

    // A stock artifact that imports runtime_proc.cwd must be rejected on the VFS stock route.
    const encoder = new TextEncoder();
    const encodeText = (value: string) => [value.length].concat(Array.from(encoder.encode(value)));
    const importBody = [1].concat(encodeText("runtime_proc"), encodeText("cwd"), [0, 0]);
    const forged = Uint8Array.from(
      [0, 97, 115, 109, 1, 0, 0, 0]
        .concat([1, 4, 1, 0x60, 0, 0])
        .concat([2, importBody.length], importBody),
    );
    const forgedPath = resolve(root, "forged-vfs.wasm");
    writeFileSync(forgedPath, forged);
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([
          { routeId: "waffle-vfs-benchmark-guest", wasmPath: forgedPath },
        ]),
      /must not import runtime_proc\.cwd/,
    );
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([
          { routeId: "coreutils-df-probe-rust", wasmPath: vfsPath },
        ]),
      /blocked source draft cannot admit a linked Wasm artifact/,
    );

    // Stock patched-libc-* inventory routes must also reject runtime_net imports.
    const netImport = [1].concat(encodeText("runtime_net"), encodeText("socket"), [0, 0]);
    const memorySection = [5, 5, 1, 1, 1, 0x80, 0x20];
    const forgedNet = Uint8Array.from(
      [0, 97, 115, 109, 1, 0, 0, 0]
        .concat([1, 4, 1, 0x60, 0, 0])
        .concat([2, netImport.length], netImport)
        .concat(memorySection),
    );
    const forgedNetPath = resolve(root, "forged-net.wasm");
    writeFileSync(forgedNetPath, forgedNet);
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([
          { routeId: "waffle-libc-sockets-stock-control", wasmPath: forgedNetPath },
        ]),
      /must not import runtime_net\.socket;/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a standalone route may name the startup object only through a same-builder shared-crt sibling", () => {
  const byId = new Map(WASI_COMMAND_STARTUP_INVENTORY.map((route) => [route.id, route]));
  const control = byId.get("waffle-c-thread-fixture");
  assert.equal(control?.status, "standalone-stock-wasi");
  assert.equal(byId.get("waffle-c-thread-cwd-probe")?.status, "shared-crt");
  if (control?.status !== "standalone-stock-wasi") return;
  const replaced = (route: WasiCommandStartupRoute) =>
    WASI_COMMAND_STARTUP_INVENTORY.map((entry) => (entry.id === route.id ? route : entry));
  const withoutSibling = replaced({ ...control, startupLinkedSibling: undefined });
  assert.throws(
    () => verifyWasiCommandStartupInventory(repoRoot, withoutSibling),
    /standalone stock-WASI route must not link waffle-command-cwd\.o/,
  );
  const foreignSibling = replaced({ ...control, startupLinkedSibling: "waffle-proof-c-command-cwd" });
  assert.throws(
    () => verifyWasiCommandStartupInventory(repoRoot, foreignSibling),
    /startup-linked sibling must be a shared-crt route built by/,
  );
});
