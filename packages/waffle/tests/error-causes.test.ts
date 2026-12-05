import { expect, test } from "bun:test";
import { describeErrorCauses } from "../core/control/error-causes.ts";
import { ProcessError } from "../core/control/errors.ts";

test("an error without causes adds no lines", () => {
  expect(describeErrorCauses(new Error("plain"))).toBe("");
  expect(describeErrorCauses("not an error")).toBe("");
});

test("aggregate members and their causes each get an indented line", () => {
  const stop = new Error("worker refused termination");
  const retirement = new ProcessError(29, "process physical retirement failed", { cause: stop });
  const cleanup = new AggregateError([retirement, "pipe close"], "Process broker cleanup failed");
  expect(describeErrorCauses(cleanup)).toBe(
    [
      "  - ProcessError: process physical retirement failed",
      "    caused by Error: worker refused termination",
      "  - pipe close",
    ].join("\n"),
  );
});

test("a cause cycle stops after one lap", () => {
  const first = new Error("first");
  const second = new Error("second", { cause: first });
  first.cause = second;
  expect(describeErrorCauses(first)).toBe(
    ["  caused by Error: second", "    caused by Error: first"].join("\n"),
  );
});
