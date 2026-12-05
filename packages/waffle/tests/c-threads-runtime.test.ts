import { expect, test, setDefaultTimeout } from "bun:test";
import { fileURLToPath } from "node:url";
import { bytes } from "../memory/index.ts";
import { cThreadControlDebt, threadGuestControlBytes } from "./c-threads-runtime-browser.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const directory = process.env.C_THREAD_FIXTURE_DIR;
const runner = fileURLToPath(new URL("./c-threads-runtime-browser-runner.ts", import.meta.url));
// One runner refusal (45 s) and, with a fixture, three retained cases (30 s each).
const budget = new SubprocessBudget("c-threads-runtime.test.ts", 150_000);

test("the C Runtime runner requires an explicit artifact and never builds one", async () => {
  const refused = await budget.child("refusal", 45_000).run([process.execPath, runner, "--bun"], {
    env: { ...process.env, C_THREAD_FIXTURE_DIR: "" },
    limitMs: 45_000,
  });
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain("set C_THREAD_FIXTURE_DIR");
}, 60_000);

for (const mode of ["pair", "repeat", "nested"]) {
  test.skipIf(!directory)(
    `retained C pthread ${mode} passes the real Bun Runtime`,
    async () => {
      const ran = await budget
        .child(mode, 30_000)
        .run([process.execPath, runner, "--bun", "--case", mode], { limitMs: 30_000 });
      expect(ran.exitCode, ran.stdout.concat(ran.stderr)).toBe(0);
    },
    45_000,
  );
}

function controlDebtSnapshot(workerBytes: number): Parameters<typeof cThreadControlDebt>[0] {
  return {
    debtBytes: 3 * workerBytes,
    holders: Array.from({ length: 3 }, () => ({
      label: "guest-control",
      scope: "worker",
      state: "debt",
      declaredBytes: workerBytes,
      grownBytes: null,
      shape: { kind: "fixed-buffer", length: bytes(workerBytes) },
    })),
  };
}

test("the C acceptance gate retains exact private control debts", () => {
  const snapshot = controlDebtSnapshot(threadGuestControlBytes);
  expect(cThreadControlDebt(snapshot, 2).passed).toBe(true);
  expect(cThreadControlDebt({ ...snapshot, debtBytes: 0 }, 2).passed).toBe(false);
  expect(cThreadControlDebt({ ...snapshot, holders: snapshot.holders.slice(1) }, 2).passed).toBe(
    false,
  );
  const changed = snapshot.holders.map((holder) => ({
    ...holder,
    declaredBytes: threadGuestControlBytes + 1,
  }));
  expect(cThreadControlDebt({ ...snapshot, holders: changed }, 2).passed).toBe(false);
  expect(cThreadControlDebt(snapshot, 16).passed).toBe(false);
});

test("the C acceptance gate rejects an extra allocation in each worker grant", () => {
  const oversizedBytes = threadGuestControlBytes + Int32Array.BYTES_PER_ELEMENT;
  expect(cThreadControlDebt(controlDebtSnapshot(oversizedBytes), 2).passed).toBe(false);
});
