import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  C_THREAD_CWD_PROBE_IMPORTS,
  C_THREAD_CWD_PROBE_WASM,
  C_THREAD_FIXTURE_RECEIPT,
  C_THREAD_FIXTURE_WASM,
  buildCThreadFixtureForTest,
  verifiedCThreadFixture,
  verifyCThreadCompiler,
  C_THREAD_FIXTURE_IMPORTS,
} from "./build-c-thread-fixture.ts";
import { inspectCThreadFixture } from "../tests/c-threads-fixture-inspect.ts";
import { SubprocessBudget } from "../tests/owned-subprocess.ts";

// Run explicitly with C_THREADS_FIXTURE_PRODUCER_TESTS=1, WASI_SDK_PATH and a private scratch root.
describe.skipIf(process.env.C_THREADS_FIXTURE_PRODUCER_TESTS !== "1")(
  "Waffle-sysroot C producer",
  () => {
    let output: string;
    let second: string;
    let native: string;
    let admitted = false;
    // Opt-in, outside the Core job. Each build makes four 120 s compiler launches and the toolchain
    // check four more; the shares below cover them, and each Bun cap adds headroom on top.
    const budget = new SubprocessBudget("c-threads-fixture-producer.test.ts", 1_800_000);
    beforeAll(() => {
      const root = process.env.C_THREADS_FIXTURE_TEST_ROOT;
      if (!root) throw new Error("C_THREADS_FIXTURE_TEST_ROOT must name task-owned scratch");
      if (!process.env.WASI_SDK_PATH) throw new Error("WASI_SDK_PATH must name the pinned SDK");
      output = join(root, "artifact");
      second = join(root, "artifact-second");
      native = join(root, "native-threads");
      for (const path of [output, second, native])
        if (existsSync(path)) throw new Error(`test output already exists: ${path}`);
      admitted = true;
    });
    afterAll(async () => {
      if (!admitted) return;
      for (const path of [output, second, native]) await budget.removeScratch(path);
    }, 60_000);

    test("the Waffle threads sysroot builds deterministic C thread bytes and receipt", async () => {
      const run = budget.child("deterministic builds", 1_080_000);
      await run.operation(1_080_000, async (signal) => {
        await buildCThreadFixtureForTest(output, signal);
        await buildCThreadFixtureForTest(second, signal);
      });
      const firstWasm = readFileSync(join(output, C_THREAD_FIXTURE_WASM));
      const firstReceipt = readFileSync(join(output, C_THREAD_FIXTURE_RECEIPT));
      expect(readFileSync(join(second, C_THREAD_FIXTURE_WASM))).toEqual(firstWasm);
      expect(readFileSync(join(second, C_THREAD_FIXTURE_RECEIPT))).toEqual(firstReceipt);
      const firstProbe = readFileSync(join(output, C_THREAD_CWD_PROBE_WASM));
      expect(readFileSync(join(second, C_THREAD_CWD_PROBE_WASM))).toEqual(firstProbe);
      const probe = inspectCThreadFixture(new Uint8Array(firstProbe));
      expect(probe.sharedMemory).toEqual({ minimum: 17, maximum: 16384, shared: true });
      expect(probe.hasThreadSpawn).toBe(true);
      expect(probe.imports.map((entry) => `${entry.module}.${entry.name}:${entry.kind}`)).toEqual(
        Array.from(C_THREAD_CWD_PROBE_IMPORTS),
      );
      const inspected = inspectCThreadFixture(new Uint8Array(firstWasm));
      expect(inspected.sharedMemory).toEqual({ minimum: 17, maximum: 16384, shared: true });
      expect(inspected.hasThreadSpawn).toBe(true);
      expect(inspected.hasThreadStart).toBe(true);
      expect(inspected.fixed32MiBImportCompatible).toBe(true);
      expect(
        inspected.imports.map((entry) => `${entry.module}.${entry.name}:${entry.kind}`),
      ).toEqual(Array.from(C_THREAD_FIXTURE_IMPORTS));
      const receipt = JSON.parse(firstReceipt.toString()) as {
        contract: { sysroot: { tag: string; target: string } };
        sysroot: { files: { path: string }[] };
      };
      expect(receipt.contract.sysroot.target).toBe("wasm32-wasip1-threads");
      const linked = receipt.sysroot.files.map((file) => file.path);
      for (const name of ["crt1-command.o", "waffle-command-cwd.o", "libc.a", "libpthread.a"])
        expect(linked).toContain(`lib/wasm32-wasip1-threads/${name}`);
    }, 1_200_000);

    test("receipt and compiler inventory verification reject tampering", async () => {
      const receipt = join(output, C_THREAD_FIXTURE_RECEIPT);
      const original = readFileSync(receipt);
      try {
        writeFileSync(receipt, original.toString().replace('"schema": 3', '"schema": 4'));
        expect(() => verifiedCThreadFixture(output)).toThrow("receipt digest does not match");
      } finally {
        writeFileSync(receipt, original);
      }
      const probe = join(output, C_THREAD_CWD_PROBE_WASM);
      const probeBytes = readFileSync(probe);
      try {
        writeFileSync(probe, Buffer.concat([probeBytes, Buffer.from([0])]));
        expect(() => verifiedCThreadFixture(output)).toThrow("C thread cwd probe output changed");
      } finally {
        writeFileSync(probe, probeBytes);
      }
      const run = budget.child("toolchain check", 560_000);
      await run.operation(560_000, (signal) => verifyCThreadCompiler(output, signal));
      expect(existsSync(join(output, C_THREAD_FIXTURE_WASM))).toBe(true);
    }, 600_000);

    test.skipIf(!process.env.C_THREADS_FIXTURE_HOST_CC)(
      "all fixture assertions run on native pthreads",
      async () => {
        const cc = process.env.C_THREADS_FIXTURE_HOST_CC;
        if (!cc) throw new Error("explicit host compiler required");
        const run = budget.child("native pthreads", 90_000);
        const source = fileURLToPath(new URL("../tests/fixtures/threads-c.c", import.meta.url));
        const built = await run.run([cc, "-pthread", "-O2", source, "-o", native], {
          limitMs: 30_000,
        });
        expect(built.exitCode, built.stderr).toBe(0);
        for (const mode of ["pair", "repeat", "nested"]) {
          const ran = await run.run([native, mode], { limitMs: 10_000 });
          expect(ran.exitCode, ran.stderr).toBe(0);
          expect(ran.stdout).toBe("c-threads-ok\n");
        }
      },
      105_000,
    );
  },
);
