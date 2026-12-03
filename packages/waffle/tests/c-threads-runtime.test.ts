import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { bytes } from "../memory/index.ts";
import { cThreadControlDebt, threadGuestControlBytes } from "./c-threads-runtime-browser.ts";

const directory = process.env.C_THREAD_FIXTURE_DIR;
const runner = fileURLToPath(new URL("./c-threads-runtime-browser-runner.ts", import.meta.url));

test("the C Runtime runner requires an explicit artifact and never builds one", async () => {
  const child = Bun.spawn([process.execPath, runner, "--bun"], {
    env: { ...process.env, C_THREAD_FIXTURE_DIR: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const errors = await new Response(child.stderr).text();
    await new Response(child.stdout).text();
    expect(await child.exited).not.toBe(0);
    expect(errors).toContain("set C_THREAD_FIXTURE_DIR");
  } finally {
    child.kill();
    await child.exited;
  }
});

for (const mode of ["pair", "repeat", "nested"]) {
  test.skipIf(!directory)(
    `retained C pthread ${mode} passes the real Bun Runtime`,
    async () => {
      const child = Bun.spawn([process.execPath, runner, "--bun", "--case", mode], {
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const output = await new Response(child.stdout).text();
        const errors = await new Response(child.stderr).text();
        expect(await child.exited, output.concat(errors)).toBe(0);
      } finally {
        child.kill();
        await child.exited;
      }
    },
    30_000,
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
