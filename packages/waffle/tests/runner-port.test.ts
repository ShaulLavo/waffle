import { afterEach, expect, test } from "bun:test";
import { portArgument, runnerPort } from "./runner-port.js";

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

test("a port argument takes 0 or a decimal port and refuses a missing or blank one", () => {
  expect(portArgument("0", "PORT")).toBe(0);
  expect(portArgument("19447", "PORT")).toBe(19447);
  for (const value of [undefined, "", " ", "\t", " 80", "80 ", "0x50", "65536"])
    expect(() => portArgument(value, "PORT")).toThrow("PORT must be a port number");
});
