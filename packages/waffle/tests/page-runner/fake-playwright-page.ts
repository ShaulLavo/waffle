import type { Page } from "playwright";

/** A stand-in for the Playwright Page a driver drives. Only the members given exist. */
export function fakePlaywrightPage(members: Partial<Record<keyof Page, unknown>>): Page {
  return members as unknown as Page;
}
