import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

function duration(file: string, name: string): number {
  const source = readFileSync(new URL(`../../server/src/${file}`, import.meta.url), "utf8");
  const seconds = new RegExp(`const ${name}: Duration = Duration::from_secs\\((\\d+)\\);`).exec(
    source,
  )?.[1];
  if (seconds === undefined) throw new Error(`Missing ${name} in ${file}`);
  return Number(seconds);
}

test("the private PC unit outlasts graceful, hard and QUIC shutdown plus log drain", () => {
  const unit = readFileSync(new URL("../../docs/private-pc.service", import.meta.url), "utf8");
  const stop = /^TimeoutStopSec=(\d+)$/m.exec(unit)?.[1];
  const shutdown =
    duration("server.rs", "SHUTDOWN_GRACE") +
    2 * duration("protocol.rs", "DRAIN") +
    duration("main.rs", "LOG_DRAIN");
  expect(Number(stop)).toBe(shutdown + 8);
});
