import type { Page } from "playwright";

/**
 * A stand-in for the Playwright Page a driver drives. Only `close`, which resolves unless given,
 * and the members given exist.
 */
export function fakePlaywrightPage(members: Partial<Record<keyof Page, unknown>>): Page {
  const page: Partial<Record<keyof Page, unknown>> = { close: async () => {}, ...members };
  return page as unknown as Page;
}
