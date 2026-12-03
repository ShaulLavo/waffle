import { expect, test } from "bun:test";
import { slowClose } from "./slow-close.js";
import {
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../../testing/process-recycling-browser-runner-control.js";

test("slowClose starts the real close at once and pads only the remainder", async () => {
  let started = false;
  let finish = () => {};
  const close = () => {
    started = true;
    return new Promise<void>((resolve) => (finish = resolve));
  };
  let settled = false;
  const closing = slowClose(close, 200)().then(() => (settled = true));
  expect(started).toBe(true);
  finish();
  await Promise.resolve();
  expect(settled).toBe(false);
  await closing;
  expect(settled).toBe(true);
});

test("a slow real close is absorbed instead of added to the simulated delay", async () => {
  // The real close takes 1 s and the control asks for at least 1.5 s. Sleeping first and then
  // closing took 2.5 s and overran this 2 s bound, as WebKit did under load in the slow-close
  // control (4.25 s padding plus a 0.75 s real exit against its 5 s bound).
  const resource = { close: slowClose(() => Bun.sleep(1000), 1500) };
  const owner: BrowserResourceOwner = { creation: Promise.resolve(resource), stopped: false };
  const owners = new Set([owner]);
  await stopBrowserResource(owners, owner, 2000);
  expect(owner.stopped).toBe(true);
  expect(owners.size).toBe(0);
});
