import { afterEach, expect, test } from "bun:test";
import { runnerPort } from "./runner-port.js";

const VARIABLE = "RUNNER_PORT_TEST";
afterEach(() => {
  delete process.env[VARIABLE];
});

test("a runner binds a free port unless one is pinned", () => {
  expect(runnerPort(VARIABLE)).toBe(0);
  process.env[VARIABLE] = "19447";
  expect(runnerPort(VARIABLE)).toBe(19447);
});

test("a pinned port that is not a port number is refused", () => {
  for (const value of ["", "-1", "1.5", "65536", "port"]) {
    process.env[VARIABLE] = value;
    expect(() => runnerPort(VARIABLE)).toThrow(`${VARIABLE} must be a port number`);
  }
});
