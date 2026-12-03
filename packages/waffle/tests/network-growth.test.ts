import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

// Each control runs in a child process. Its timeout is only a hang guard, and the test cap
// sits strictly above it, so a hung child is killed and reported before Bun gives up on the
// test. Under stress-ng the buffer growth control took up to 293 s (55 s typical), far past the
// old 45 s guard; speed is not what it checks.
const CLEANUP_MARGIN_MS = 30_000;

function control(script: string, args: readonly string[], hangMs: number): string {
  return execFileSync(process.execPath, [new URL(script, import.meta.url).pathname].concat(args), {
    encoding: "utf8",
    timeout: hangMs,
    killSignal: "SIGKILL",
  });
}

const GROWTH_HANG_MS = 900_000;
for (const form of ["wasm", "buffer"]) {
  test(
    `${form} all 136 slabs preserve fragmented full queues and reuse`,
    () => {
      const output = control("./network-growth-control.ts", [form], GROWTH_HANG_MS);
      expect(output).toContain('"growthPages":');
      console.log(output.trim());
    },
    GROWTH_HANG_MS + CLEANUP_MARGIN_MS,
  );
}

const RESOURCE_HANG_MS = 60_000;
for (const form of ["wasm", "buffer"]) {
  for (const mode of ["churn", "envelope"]) {
    test(
      `${form} ${mode} refuses without allocation and stays healthy`,
      () => {
        const output = control("./network-resource-control.ts", [form, mode], RESOURCE_HANG_MS);
        expect(output).toContain('"result":"pass"');
      },
      RESOURCE_HANG_MS + CLEANUP_MARGIN_MS,
    );
  }
}
