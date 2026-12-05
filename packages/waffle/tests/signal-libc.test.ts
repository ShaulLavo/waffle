import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runSignalCases, signalCases } from "./signal-libc-runtime.ts";

const fixtures = process.env.WAFFLE_LIBC_FIXTURES;

// tests/fixtures/signal-guest.c through one real runtime: each case prints and ends as it does
// natively on Linux. `bun run test:libc` builds the guest and runs this file.
test.skipIf(!fixtures)(
  "signal guest matches Linux on real runtime Workers",
  async () => {
    const source = new Uint8Array(readFileSync(join(fixtures!, "signal-guest.wasm")));
    const expected = signalCases.map(({ name, stdout, end }) => ({ name, stdout, end }));
    expect(await runSignalCases(source)).toEqual(expected);
  },
  120_000,
);
