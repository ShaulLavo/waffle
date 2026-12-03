import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright";
import type { DurableWriteReceipt } from "../index.js";
import { navigateTestPage } from "../testing/browser-navigation.js";
import { waitForPageCondition } from "../testing/page-wait.js";

async function openPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage();
  await navigateTestPage(page, `${origin}/durable-write`, { waitUntil: "load" });
  return page;
}

function receipt(
  value: Awaited<ReturnType<typeof window.durableWriteTest.save>>,
): DurableWriteReceipt {
  if (!("ownerId" in value)) assert.fail(`Expected receipt, received ${JSON.stringify(value)}`);
  assert.ok(value.ownerId);
  assert.ok(value.operation > 0n);
  assert.ok(Number.isSafeInteger(value.generation) && value.generation > 0);
  return value;
}

async function captured(owner: Page): Promise<number> {
  await waitForPageCondition(owner, () => Boolean(window.durableWriteTest.generation()));
  const generation = await owner.evaluate(() => window.durableWriteTest.generation());
  assert.ok(generation !== undefined);
  return generation;
}

async function exactCut(owner: Page, peer: Page, baseline: DurableWriteReceipt): Promise<void> {
  await owner.evaluate(() => window.durableWriteTest.write("/root/exact", "before"));
  const version = await peer.evaluate(() => window.durableWriteTest.rootedVersion("exact"));
  await owner.evaluate(() => window.durableWriteTest.arm("hold", "captured value"));
  const writing = peer.evaluate(
    (version) => window.durableWriteTest.saveRooted("exact", "captured value", version),
    version,
  );
  void writing.catch(() => {});
  const generation = await captured(owner);
  assert.equal(
    await owner.evaluate(() => window.durableWriteTest.read("/root/exact")),
    "captured value",
  );
  assert.equal(await peer.evaluate(() => window.durableWriteTest.pending()), true);
  await owner.evaluate(() => window.durableWriteTest.write("/root/exact", "superseding value"));
  await owner.evaluate(() => window.durableWriteTest.release());
  const committed = receipt(await writing);
  assert.equal(committed.generation, generation);
  assert.equal(committed.ownerId, baseline.ownerId);
  assert.ok(committed.operation > baseline.operation);
  assert.ok(committed.version && committed.version !== version);
  assert.notEqual(
    committed.version,
    await peer.evaluate(() => window.durableWriteTest.rootedVersion("exact")),
  );
  assert.equal(
    await peer.evaluate(() => window.durableWriteTest.read("/root/exact")),
    "superseding value",
  );
}

async function quota(owner: Page, writer: Page): Promise<void> {
  await owner.evaluate(() => window.durableWriteTest.arm("quota", "quota value"));
  assert.deepEqual(
    await writer.evaluate(() => window.durableWriteTest.save("/quota", "quota value")),
    {
      code: "QUOTA_EXCEEDED",
      typed: true,
    },
  );
  assert.deepEqual(
    await writer.evaluate(() => window.durableWriteTest.save("/saved", "bad", true)),
    {
      errno: 20,
    },
  );
  assert.equal(
    await writer.evaluate(() => window.durableWriteTest.read("/saved")),
    "committed value",
  );
  await writer.evaluate(() => window.durableWriteTest.flush());
  receipt(await writer.evaluate(() => window.durableWriteTest.save("/after-quota", "recovered")));
}

async function crash(owner: Page, peer: Page, baseline: DurableWriteReceipt): Promise<void> {
  await owner.evaluate(() => window.durableWriteTest.arm("hold", "uncommitted value"));
  const writing = peer.evaluate(() => window.durableWriteTest.save("/lost", "uncommitted value"));
  void writing.catch(() => {});
  await captured(owner);
  assert.equal(
    await owner.evaluate(() => window.durableWriteTest.read("/lost")),
    "uncommitted value",
  );
  assert.equal(await peer.evaluate(() => window.durableWriteTest.pending()), true);
  // Closing the actual tab without calling Runtime.dispose destroys its filesystem worker.
  await owner.close();
  assert.deepEqual(await writing, { code: "OWNER_LOST", typed: true });
  await peer.evaluate(() => window.durableWriteTest.flush());
  assert.equal(
    await peer.evaluate(() => window.durableWriteTest.read("/saved")),
    "committed value",
  );
  assert.equal(await peer.evaluate(() => window.durableWriteTest.read("/lost")), undefined);
  const successor = receipt(
    await peer.evaluate(() => window.durableWriteTest.save("/fresh", "new owner")),
  );
  assert.notEqual(successor.ownerId, baseline.ownerId);
  assert.ok(successor.generation > baseline.generation);
}

async function crashDuringUpload(context: BrowserContext, origin: string): Promise<void> {
  const name = `durable-upload-${crypto.randomUUID()}`;
  const owner = await openPage(context, origin);
  const peer = await openPage(context, origin);
  try {
    await owner.evaluate((name) => window.durableWriteTest.open(name, name), name);
    await peer.evaluate((name) => window.durableWriteTest.open(name), name);
    await owner.evaluate(() => window.durableWriteTest.holdUpload());
    const writing = peer.evaluate(() =>
      window.durableWriteTest.save("/upload", "x".repeat(1048577)),
    );
    void writing.catch(() => {});
    await waitForPageCondition(owner, () => window.durableWriteTest.chunkHeld());
    assert.equal(await peer.evaluate(() => window.durableWriteTest.pending()), true);
    await owner.close();
    assert.deepEqual(await writing, { code: "OWNER_LOST", typed: true });
    await peer.evaluate(() => window.durableWriteTest.flush());
    assert.equal(await peer.evaluate(() => window.durableWriteTest.read("/upload")), undefined);
    receipt(await peer.evaluate(() => window.durableWriteTest.save("/fresh", "new owner")));
    await peer.evaluate(() => window.durableWriteTest.dispose());
  } finally {
    await Promise.allSettled([owner.close(), peer.close()]);
  }
}

export async function runDurableWriteBrowser(
  context: BrowserContext,
  origin: string,
): Promise<void> {
  const name = `durable-write-${crypto.randomUUID()}`;
  const owner = await openPage(context, origin);
  const peer = await openPage(context, origin);
  await owner.evaluate((name) => window.durableWriteTest.open(name, name), name);
  await peer.evaluate((name) => window.durableWriteTest.open(name), name);
  const baseline = receipt(
    await owner.evaluate(() => window.durableWriteTest.save("/saved", "committed value")),
  );
  await exactCut(owner, peer, baseline);
  await quota(owner, peer);
  await crash(owner, peer, baseline);
  await peer.evaluate(() => window.durableWriteTest.dispose());
  await peer.evaluate((name) => window.durableWriteTest.open(name, name, true), name);
  assert.equal(await peer.evaluate(() => window.durableWriteTest.read("/fresh")), "new owner");
  await quota(peer, peer);
  await peer.evaluate(() => window.durableWriteTest.dispose());
  await peer.close();
  await crashDuringUpload(context, origin);
}
