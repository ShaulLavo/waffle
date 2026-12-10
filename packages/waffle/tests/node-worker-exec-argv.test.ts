import { expect, test } from "bun:test";
import { threadExecArgv } from "../adapter/node-worker.js";

test("service threads inherit the consumer's Node flags but not the parent's entry flags", () => {
  expect(
    threadExecArgv([
      "--conditions=custom",
      "--import",
      "./hooks.js",
      "--enable-source-maps",
      "--input-type=module",
      "-e",
      "console.log(1)",
      "--test",
      "--test-timeout=5",
      "--watch-path=src",
      "--inspect-brk=9229",
      "--print",
      "1 + 1",
    ]),
  ).toEqual(["--conditions=custom", "--import", "./hooks.js", "--enable-source-maps"]);
});
