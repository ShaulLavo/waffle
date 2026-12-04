import { appendFileSync } from "node:fs";
import { afterEach, beforeEach } from "bun:test";

/**
 * Preloaded by `test-stall-reporter.ts`: marks each test's start and end, with this process id
 * and test file, in the file `WAFFLE_TEST_PROGRESS` names. Does nothing without it.
 */
const progress = process.env.WAFFLE_TEST_PROGRESS;
if (progress) {
  const mark = (sign: string) =>
    appendFileSync(progress, `${sign} ${process.pid} ${Date.now()} ${Bun.main}\n`);
  beforeEach(() => mark("+"));
  afterEach(() => mark("-"));
}
