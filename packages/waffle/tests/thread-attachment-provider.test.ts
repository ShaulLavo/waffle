import { describe, expect, test } from "bun:test";
import {
  AttachmentStep,
  DetachWitness,
  ThreadAttachmentEpoch,
  type AttachedThread,
  type ProviderWitness,
  type ThreadAttachmentProvider,
} from "../browser/process-broker/thread-attachments.js";

// T-I6, attachment half: the W3 graphics seam on the thread attachment lifecycle, proven with a
// fake connection. One primary connection per epoch; one facade per attached thread.

const EPOCH = 3;
const MAIN = { tid: 1 } as const;
const SIBLING = { tid: 2 } as const;
const GRAPHICS = "graphics";

interface Request {
  readonly tid: number;
  readonly reply: PromiseWithResolvers<void>;
}

/** A fake primary graphics connection and the provider that hands its facades to threads. */
class FakeConnection {
  readonly events: string[] = [];
  readonly facades = new Map<number, { rejecting: boolean }>();
  readonly accepted = new Set<Request>();
  hostRetired = 0;
  closes = 0;
  #witness: ProviderWitness | undefined;

  readonly provider: ThreadAttachmentProvider<number> = {
    name: GRAPHICS,
    attach: (thread, witness) => {
      this.#witness = witness;
      this.facades.set(thread.tid, { rejecting: false });
      this.events.push(`attach ${thread.tid}`);
      return thread.tid;
    },
    revoke: (thread) => {
      // Refuse new work on the facade, then settle what it already accepted.
      const facade = this.facades.get(thread.tid);
      if (facade) facade.rejecting = true;
      this.events.push(`revoke ${thread.tid}`);
      return this.settle(thread.tid);
    },
    detach: (thread, witness) => {
      this.facades.delete(thread.tid);
      this.events.push(`detach ${thread.tid} ${witness}`);
    },
    close: (epoch) => {
      this.closes++;
      this.events.push(`close ${epoch}`);
      // Host retirement: the connection's host resources go with its one close.
      this.hostRetired++;
    },
  };

  /** A thread's call on its facade: accepted until revocation or the witness rejects it. */
  request(tid: number): Request | undefined {
    if (this.facades.get(tid)?.rejecting !== false) return undefined;
    const request = { tid, reply: Promise.withResolvers<void>() };
    this.accepted.add(request);
    void request.reply.promise.then(() => this.accepted.delete(request));
    return request;
  }

  async settle(tid: number): Promise<void> {
    await Promise.all(
      Array.from(this.accepted)
        .filter((request) => request.tid === tid)
        .map((request) => request.reply.promise),
    );
    this.events.push(`settled ${tid}`);
  }

  /**
   * No thread of the epoch can reach the connection: publication sealed, accepted requests
   * settled, the sole reply reader handed off and every facade rejecting.
   */
  async noMoreAccess(): Promise<void> {
    for (const facade of this.facades.values()) facade.rejecting = true;
    await Promise.all(Array.from(this.accepted, (request) => request.reply.promise));
    this.events.push("no-more-access");
    this.#witness!.noMoreAccess();
  }
}

/** A CPU-owned attachment (a lane or park word): it detaches only on a physical stop witness. */
function cpuAttachment(detaches: string[]): ThreadAttachmentProvider<null> {
  return {
    name: "lane",
    attach: () => null,
    revoke: () => {},
    detach: (thread, witness) => void detaches.push(`${thread.tid} ${witness}`),
  };
}

function epochWith(connection: FakeConnection, detaches: string[] = []) {
  const reports: unknown[] = [];
  const epoch = new ThreadAttachmentEpoch(
    EPOCH,
    [cpuAttachment(detaches), connection.provider],
    (error) => reports.push(error),
  );
  return { epoch, reports };
}

describe("T-I6: the W3 provider seam on thread attachments", () => {
  test("revocation settles a facade's accepted requests before the thread's stop, however late", async () => {
    const connection = new FakeConnection();
    const { epoch, reports } = epochWith(connection);
    expect(epoch.attach(MAIN)).toEqual({ lane: null, [GRAPHICS]: MAIN.tid });
    const accepted = connection.request(MAIN.tid)!;
    let settled = false;
    const settlement = epoch.revoke(MAIN).then(() => {
      settled = true;
    });
    // Revocation refused new work at once, but the accepted request has not replied.
    expect(connection.request(MAIN.tid)).toBeUndefined();
    await Bun.sleep(1);
    expect(settled).toBe(false);
    expect(epoch.step(GRAPHICS, MAIN.tid)).toBe(AttachmentStep.REVOKED);
    accepted.reply.resolve();
    await settlement;
    // Only now may the thread's reply reader be stopped and the attachment detached.
    epoch.detach(MAIN, DetachWitness.STOPPED);
    epoch.retire();
    expect(connection.events).toEqual([
      `attach ${MAIN.tid}`,
      `revoke ${MAIN.tid}`,
      `settled ${MAIN.tid}`,
      `detach ${MAIN.tid} ${DetachWitness.STOPPED}`,
      `close ${EPOCH}`,
    ]);
    expect(reports).toEqual([]);
  });

  test("a no-more-access witness with a CPU Worker still live ends in one close and host retirement", async () => {
    const connection = new FakeConnection();
    const cpu: string[] = [];
    const { epoch, reports } = epochWith(connection, cpu);
    epoch.attach(MAIN);
    epoch.attach(SIBLING);
    const inFlight = connection.request(SIBLING.tid)!;
    const witnessed = connection.noMoreAccess();
    inFlight.reply.resolve();
    await witnessed;
    // Both threads detach from the provider on its witness; their CPU attachments stay live.
    expect(connection.facades.size).toBe(0);
    expect(connection.closes).toBe(1);
    expect(connection.hostRetired).toBe(1);
    expect(epoch.step("lane", MAIN.tid)).toBe(AttachmentStep.ATTACHED);
    expect(epoch.step("lane", SIBLING.tid)).toBe(AttachmentStep.ATTACHED);
    expect(cpu).toEqual([]);
    // A thread admitted after the witness never sees the connection.
    expect(epoch.attach({ tid: 3 })).toEqual({ lane: null, [GRAPHICS]: null });
    // The CPU Workers stop later and the epoch retires: nothing reaches the provider again.
    for (const tid of [MAIN.tid, SIBLING.tid, 3]) {
      await epoch.revoke({ tid });
      epoch.detach({ tid }, DetachWitness.STOPPED);
    }
    epoch.retire();
    expect(cpu).toEqual([
      `${MAIN.tid} ${DetachWitness.STOPPED}`,
      `${SIBLING.tid} ${DetachWitness.STOPPED}`,
      `3 ${DetachWitness.STOPPED}`,
    ]);
    expect(connection.closes).toBe(1);
    expect(connection.hostRetired).toBe(1);
    expect(connection.events).toEqual([
      `attach ${MAIN.tid}`,
      `attach ${SIBLING.tid}`,
      "no-more-access",
      `detach ${MAIN.tid} ${DetachWitness.PROVIDER}`,
      `detach ${SIBLING.tid} ${DetachWitness.PROVIDER}`,
      `close ${EPOCH}`,
    ]);
    expect(reports).toEqual([]);
  });

  test("the epoch's one close comes after every thread's detach", async () => {
    const connection = new FakeConnection();
    const { epoch, reports } = epochWith(connection);
    const threads: AttachedThread[] = [MAIN, SIBLING];
    for (const thread of threads) epoch.attach(thread);
    await epoch.revoke(SIBLING);
    epoch.detach(SIBLING, DetachWitness.STOPPED);
    // Process exit retires the epoch while the main image's stop is still unproven.
    epoch.retire();
    await epoch.revoke(MAIN);
    epoch.detach(MAIN, DetachWitness.UNPROVEN);
    expect(connection.closes).toBe(0);
    expect(epoch.step(GRAPHICS, MAIN.tid)).toBe(AttachmentStep.UNPROVEN);
    // A later physical witness does not reopen the provider; only its own witness proves access gone.
    epoch.detach(MAIN, DetachWitness.STOPPED);
    expect(connection.closes).toBe(0);
    await connection.noMoreAccess();
    expect(connection.closes).toBe(1);
    expect(connection.events.slice(-2)).toEqual(["no-more-access", `close ${EPOCH}`]);
    const lastDetach = connection.events.findLastIndex((event) => event.startsWith("detach"));
    expect(lastDetach).toBeLessThan(connection.events.indexOf(`close ${EPOCH}`));
    expect(reports).toEqual([]);
  });
});
