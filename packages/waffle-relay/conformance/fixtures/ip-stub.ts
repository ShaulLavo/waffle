#!/usr/bin/env bun
// An `ip` stand-in for meta/lab.test.ts: `ip -j -4 route show table all` prints STUB_ROUTES (a JSON
// list of route entries, default none). Any other call fails.
const args = process.argv.slice(2).join(" ");
if (args !== "-j -4 route show table all") {
  process.stderr.write(`ip stub: unhandled ${args}\n`);
  process.exit(2);
}
process.stdout.write((process.env.STUB_ROUTES ?? "[]") + "\n");
