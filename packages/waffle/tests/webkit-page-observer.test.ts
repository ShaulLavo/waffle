import { afterEach, expect, spyOn, test } from "bun:test";
import type { Page } from "playwright";
import { observeWebKitPage } from "../testing/webkit-diagnostics.ts";

const errors = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => errors.mockClear());

function fakePage(): Page {
  const fake = {
    once: () => fake,
    url: () => "http://127.0.0.1:1/?token",
    isClosed: () => false,
    context: () => ({ browser: () => ({ isConnected: () => true }) }),
  };
  return fake as unknown as Page;
}
function reports(): Record<string, unknown>[] {
  return errors.mock.calls.map(([line]) => JSON.parse(String(line)));
}

test("a failure caused by shutdown still names the phase the page was in", () => {
  const diagnostics = observeWebKitPage(fakePage(), "link");
  diagnostics.enter("evaluation");
  diagnostics.shutdown("signal shutdown");
  diagnostics.enter("late phase");
  diagnostics.fail();
  expect(reports()).toEqual([
    {
      webkitPage: "link",
      event: "failure",
      phase: "evaluation",
      shutdown: "signal shutdown",
      url: "http://127.0.0.1:1/",
      closed: false,
      browserConnected: true,
    },
  ]);
});

test("a failure before shutdown reports no shutdown reason", () => {
  const diagnostics = observeWebKitPage(fakePage(), "link");
  diagnostics.enter("navigation");
  diagnostics.fail();
  expect(reports()[0]).toMatchObject({ phase: "navigation" });
  expect(reports()[0]).not.toHaveProperty("shutdown");
});
