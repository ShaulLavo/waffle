import type { engines } from "../browser-runner-lifecycle.js";
import { LocalBrowserDriver } from "./local-browser-driver.js";

export { scriptProbeLimitMs } from "./local-browser-driver.js";

/** Drives a local Playwright browser that `start` launches and `stop` closes. */
export class PlaywrightDriver extends LocalBrowserDriver {
  constructor(engine: keyof typeof engines, scratch: string, launchArgs?: readonly string[]) {
    // The published driver always launches its own browser: no supplied page or observations.
    super(engine, scratch, launchArgs, {});
  }
}
