import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { bytes } from "../memory/index.ts";
import { cThreadControlDebt } from "./c-threads-runtime-browser.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";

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

test("the C acceptance gate retains exact private control debts", () => {
  const snapshot: Parameters<typeof cThreadControlDebt>[0] = {
    debtBytes: 240,
    holders: Array.from({ length: 3 }, () => ({
      label: "guest-control",
      scope: "worker",
      state: "debt",
      declaredBytes: 80,
      grownBytes: null,
      shape: { kind: "fixed-buffer", length: bytes(80) },
    })),
  };
  expect(cThreadControlDebt(snapshot, 2).passed).toBe(true);
  expect(cThreadControlDebt({ ...snapshot, debtBytes: 0 }, 2).passed).toBe(false);
  expect(cThreadControlDebt({ ...snapshot, holders: snapshot.holders.slice(1) }, 2).passed).toBe(
    false,
  );
  const changed = snapshot.holders.map((holder) => ({ ...holder, declaredBytes: 64 }));
  expect(cThreadControlDebt({ ...snapshot, holders: changed }, 2).passed).toBe(false);
  expect(cThreadControlDebt(snapshot, 16).passed).toBe(false);
});
