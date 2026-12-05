import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runSignalCases, runtimeSignalCases } from "./signal-libc-runtime.ts";

const fixtures = process.env.WAFFLE_LIBC_FIXTURES;

// tests/fixtures/signal-guest.c through one real runtime: each case prints and ends as it does
// natively on Linux. abort-guest.c linked as a Waffle command ends with SIGABRT.
// `bun run test:libc` builds the guests and runs this file.
test.skipIf(!fixtures)(
  "signal guest matches Linux on real runtime Workers",
  async () => {
    const read = (name: string) => new Uint8Array(readFileSync(join(fixtures!, name)));
    const guests = { signals: read("signal-guest.wasm"), abortCommand: read("abort-command.wasm") };
    const expected = runtimeSignalCases.map(({ name, stdout, end }) => ({ name, stdout, end }));
    expect(await runSignalCases(guests)).toEqual(expected);
  },
  120_000,
);
