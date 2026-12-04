import { resolve } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { navigateTestPage } from "../testing/browser-navigation.js";
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js";
import { Errno } from "../vfs/errno.js";
import type { DeletePageApi } from "./workspace-delete-browser.js";

type EngineName = keyof typeof engines;

interface PageHandle {
  readonly __waffleWorkspaceDelete: DeletePageApi;
}

const PAGE_HTML =
  '<!doctype html><meta charset="utf-8"><script type="module" src="/delete-cases.js"></script>';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function openReadyPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage();
  await navigateTestPage(page, origin);
  for (let attempt = 0; attempt < 200; attempt++) {
    const ready = await page.evaluate(() =>
      Boolean((globalThis as unknown as Partial<PageHandle>).__waffleWorkspaceDelete),
    );
    if (ready) return page;
    await page.waitForTimeout(10);
  }
  throw new Error("Timed out waiting for workspace-delete-browser module");
}

async function runClosedWorkerRound(
  context: BrowserContext,
  deleter: Page,
  origin: string,
  round: number,
): Promise<void> {
  const owner = await openReadyPage(context, origin);
  const id = await owner.evaluate(
    (label) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.createAndOpenWorker(label),
    `closed-worker-${round}`,
  );
  await expectOpenElsewhere(deleter, id, true);
  await owner.close();

  await deleter.evaluate(
    ([targetId]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.waitForLockFree(
        targetId!,
        15_000,
      ),
    [id],
  );
  await expectOpenElsewhere(deleter, id, false);

  const outcome = await deleter.evaluate(
    (targetId) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.removeAndInspect(
        targetId,
        500,
        false,
      ),
    id,
  );
  assert(
    outcome.status === "deleted" || outcome.status === "queued",
    `Unexpected remove status: ${outcome.status}`,
  );
  assert(!outcome.listedAfterRemove, "Deleted workspace remained visible in list()");
  if (outcome.status === "queued") {
    // Firefox can finish the closed-page deletion right after returning `queued`, so only assert
    // final settlement here; deterministic lock-held/EBUSY checks live in the dangling-IDB case.
    const settled = await deleter.evaluate(
      (targetId) =>
        (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.awaitQueuedSettled(targetId),
      id,
    );
    assert(!settled.lockHeldAfterSettled, "Lock stayed held after queued removal settled");
  }
  await verifyRemovedStaysRemoved(deleter, id);
}

/** Another page's view of whether a workspace is open, through `list()` and `inspect()`. */
async function expectOpenElsewhere(page: Page, id: string, open: boolean): Promise<void> {
  const seen = await page.evaluate(
    (targetId) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.openElsewhere(targetId),
    id,
  );
  assert(
    seen.listed === open && seen.inspected === open,
    `Expected openElsewhere ${open} for ${id}, saw ${JSON.stringify(seen)}`,
  );
}

/** A stale route to a removed workspace fails to mount instead of formatting an empty one. */
async function verifyRemovedStaysRemoved(page: Page, id: string): Promise<void> {
  const stale = await page.evaluate(
    (targetId) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.mountRemoved(targetId),
    id,
  );
  assert(stale.errno === Errno.ENOENT, `Expected ENOENT mounting a removed id, got ${stale.errno}`);
  assert(!stale.recreated, "Mounting a removed workspace recreated its storage");
}

async function verifyClosedPageWorkerDelete(
  context: BrowserContext,
  origin: string,
): Promise<void> {
  const deleter = await openReadyPage(context, origin);
  try {
    for (let round = 0; round < 3; round++) {
      await runClosedWorkerRound(context, deleter, origin, round);
    }
  } finally {
    await deleter.close();
  }
}

async function verifyDanglingIdbConnectionQueuesAndSettles(
  context: BrowserContext,
  origin: string,
): Promise<void> {
  const holder = await openReadyPage(context, origin);
  const deleter = await openReadyPage(context, origin);
  try {
    const id = await holder.evaluate(() =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.createAndHoldDanglingIdb(
        "dangling-idb",
      ),
    );

    const outcome = await deleter.evaluate(
      (targetId) =>
        (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.removeAndInspect(
          targetId,
          250,
          true,
        ),
      id,
    );
    assert(outcome.status === "queued", `Expected queued status, got ${outcome.status}`);
    assert(outcome.lockHeldImmediately, "Queued removal dropped the exclusive workspace lock");
    assert(!outcome.listedAfterRemove, "Queued removal left workspace visible in list()");
    assert(
      outcome.concurrentRemoveErrno === Errno.EBUSY,
      `Expected EBUSY (${Errno.EBUSY}) on concurrent remove, got ${outcome.concurrentRemoveErrno}`,
    );

    await holder.evaluate(
      ([targetId]) =>
        (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.closeDanglingIdb(targetId!),
      [id],
    );

    const settled = await deleter.evaluate(
      ([targetId]) =>
        (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.awaitQueuedSettled(targetId!),
      [id],
    );
    assert(!settled.lockHeldAfterSettled, "Workspace lock stayed held after delete settled");
    await verifyRemovedStaysRemoved(deleter, id);
  } finally {
    await holder.close();
    await deleter.close();
  }
}

/**
 * A page whose runtime declines one takeover and then releases: the other page hears busy
 * `declined`, then gets the workspace with the checkpoint the owner wrote while still open.
 */
async function verifyConsentingTakeover(context: BrowserContext, origin: string): Promise<void> {
  const owner = await openReadyPage(context, origin);
  const requester = await openReadyPage(context, origin);
  try {
    const id = await owner.evaluate(() =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.openConsentingWorker(
        "consenting",
        ["decline", "release"],
      ),
    );
    const takeOver = () =>
      requester.evaluate(
        (targetId) =>
          (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.takeOver(targetId),
        id,
      );
    const declined = await takeOver();
    assert(
      declined.status === "busy" && declined.reason === "declined",
      `Expected a declined takeover, got ${JSON.stringify(declined)}`,
    );
    await expectOpenElsewhere(requester, id, true);
    const released = await takeOver();
    assert(released.status === "released", `Expected a release, got ${JSON.stringify(released)}`);
    const checkpoint = await requester.evaluate(
      (targetId) =>
        (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.readWorkspaceFile(
          targetId,
          "checkpoint.txt",
        ),
      id,
    );
    assert(checkpoint === "round 2", `Expected the second checkpoint, read ${checkpoint}`);
  } finally {
    await owner.close();
    await requester.close();
  }
}

async function closeBrowserContext(
  lifecycle: BrowserRunnerLifecycle,
  context: BrowserContext | undefined,
  persistent: boolean,
): Promise<void> {
  if (!context) return;
  if (persistent) {
    await lifecycle.closeContext(context);
    return;
  }
  await context.close();
}

async function runBrowser(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  engine: EngineName,
): Promise<void> {
  const previousTmp = process.env.TMPDIR;
  if (engine === "firefox" && process.platform === "linux") {
    process.env.TMPDIR = await lifecycle.directory(
      process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm",
      "waffle-ff-del-",
    );
  }
  const browser: Browser = await lifecycle.launch(engine);
  let context: BrowserContext | undefined;
  let profile: string | undefined;
  try {
    if (engine === "webkit") {
      profile = await lifecycle.directory(lifecycle.scratch, "webkit-delete-profile-");
      context = await lifecycle.persistent("webkit", profile);
    } else {
      context = await browser.newContext();
    }
    await verifyClosedPageWorkerDelete(context, origin);
    await verifyDanglingIdbConnectionQueuesAndSettles(context, origin);
    await verifyConsentingTakeover(context, origin);
    console.log(
      `PASS ${engine} ${browser.version()}: closed-page worker delete, dangling-IDB queued delete, consenting takeover`,
    );
  } finally {
    await closeBrowserContext(lifecycle, context, Boolean(profile));
    if (profile && context) await lifecycle.removeDirectory(profile);
    await lifecycle.closeBrowser(browser);
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  }
}

async function main(args: readonly string[]): Promise<void> {
  const selected = (args.length ? args : ["firefox"]) as EngineName[];
  for (const name of selected) {
    if (!(name in engines)) throw new Error(`Unknown browser: ${name}`);
  }
  const lifecycle = new BrowserRunnerLifecycle();
  try {
    await lifecycle.init();
    const origin = lifecycle.serve({
      "/": PAGE_HTML,
      "/delete-cases.js": await browserBundle(
        resolve(import.meta.dir, "workspace-delete-browser.ts"),
      ),
      "/fs-worker.js": await browserBundle(resolve(import.meta.dir, "../browser/fs-worker.ts")),
    });
    for (const engine of selected) {
      await runBrowser(lifecycle, origin, engine);
    }
  } finally {
    await lifecycle.close();
  }
}

if (import.meta.main) await main(process.argv.slice(2));
