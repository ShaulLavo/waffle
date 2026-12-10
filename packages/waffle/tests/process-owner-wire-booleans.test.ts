import { expect, test } from "bun:test";
import {
  collectDirectoryProcess,
  findDirectoryProcess,
  peekConfirmedDirectoryProcess,
} from "../proc/directory.js";
import { claimOutcome } from "../proc/outcome.js";
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js";
import type { OwnerControlMessage, OwnerPageMessage } from "../proc/owner/service.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import { InProcessOwnerWorker, ownerHostOver } from "./owner-page-helpers.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

/** Values that crossed the Worker boundary unchecked; none of them is the literal `true`. */
const MALFORMED: readonly unknown[] = [1, "true", {}];
/** A hang cap on each reply, not a timing assertion. */
const REPLY_CAP_MS = 10_000;

async function settles<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle`)), REPLY_CAP_MS);
  });
  try {
    return await Promise.race([promise, cap]);
  } finally {
    clearTimeout(timer);
  }
}

type SignalResult = Extract<OwnerPageMessage, { type: typeof OwnerPageType.SIGNAL_RESULT }>;

interface ForgedFields {
  readonly ok?: unknown;
  readonly found?: unknown;
  readonly delivered?: unknown;
  readonly retire?: unknown;
}

/**
 * The real owner, except that its exec-commit and signal replies carry `fields` as they would if
 * a reply skipped the owner's typing, and the page's confirm request carries a forged `retire`.
 */
class ForgingOwnerWorker extends InProcessOwnerWorker {
  constructor(private readonly fields: ForgedFields) {
    super();
  }

  override postMessage(message: OwnerControlMessage): void {
    if (message.type === OwnerControlType.EXEC_COMMIT) {
      this.reply({ type: OwnerPageType.EXEC_COMMITTED, id: message.id, fatal: 0, ...this.fields });
      return;
    }
    if (message.type === OwnerControlType.SIGNAL_PID) {
      this.reply({
        type: OwnerPageType.SIGNAL_RESULT,
        id: message.id,
        ok: true,
        found: true,
        delivered: true,
        pids: [message.pid],
        fatalPids: [],
        ...this.fields,
      });
      return;
    }
    if (message.type === OwnerControlType.CONFIRM_PROCESS) {
      super.postMessage({ ...message, retire: this.fields.retire } as OwnerControlMessage);
      return;
    }
    super.postMessage(message);
  }

  private reply(data: Record<string, unknown>): void {
    setTimeout(() => this.onmessage?.({ data } as MessageEvent));
  }
}

function registeredRoot(fields: ForgedFields) {
  const worker = new ForgingOwnerWorker(fields);
  const host = ownerHostOver(worker);
  const root = createWorkerProcessTransport({ capacity: 4 });
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
  const key = host.registerRoot(root, createTestVfsIdentity());
  return { host, root, key };
}

async function commitOutcome(ok: unknown): Promise<number | ProcessError> {
  const { host, root, key } = registeredRoot({ ok });
  try {
    return await settles(
      host.commitExec(key, root.slot, root.pid, 1, 0).catch((error: unknown) => {
        if (error instanceof ProcessError) return error;
        throw error;
      }),
      "the exec-commit reply",
    );
  } finally {
    host.dispose();
  }
}

test("an exec-commit reply succeeds only when ok is the literal true", async () => {
  expect(await commitOutcome(true)).toBe(0);
  for (const ok of MALFORMED.concat([false])) {
    const outcome = await commitOutcome(ok);
    expect(outcome).toBeInstanceOf(ProcessError);
    expect((outcome as ProcessError).errno).toBe(ProcessErrno.SRCH);
  }
});

async function signalOutcome(fields: Partial<Record<keyof SignalResult, unknown>>) {
  const { host, root, key } = registeredRoot(fields);
  try {
    return await settles(
      host.signalPid(key, root.pid, 0).catch((error: unknown) => {
        if (error instanceof ProcessError) return error;
        throw error;
      }),
      "the signal reply",
    );
  } finally {
    host.dispose();
  }
}

test("a signal reply succeeds only when ok is the literal true", async () => {
  expect(await signalOutcome({ ok: true })).toMatchObject({ found: true, delivered: true });
  for (const ok of MALFORMED.concat([false])) {
    const outcome = await signalOutcome({ ok });
    expect(outcome).toBeInstanceOf(ProcessError);
    expect((outcome as ProcessError).errno).toBe(ProcessErrno.INVAL);
  }
});

test("a signal reply reports found and delivered only for the literal true", async () => {
  for (const value of MALFORMED.concat([false])) {
    expect(await signalOutcome({ found: value, delivered: value })).toEqual({
      found: false,
      delivered: false,
      pids: expect.any(Array),
      fatalPids: [],
    });
  }
});

/**
 * Confirm an exited root's row with `retire`, and report whether the owner collected it. A row the
 * owner keeps must still be confirmed and collectible by a later wait.
 */
async function retiredRow(retire: unknown): Promise<boolean> {
  const { host, root, key } = registeredRoot({ retire });
  try {
    claimOutcome(workerProcessState(root).signals.outcome, { kind: "exited", code: 0 });
    await settles(host.confirmProcess(key, root.slot, root.pid), "the confirm reply");
    if (findDirectoryProcess(root, root.pid) === undefined) return true;
    expect(peekConfirmedDirectoryProcess(root)).toMatchObject({ kind: "exited", code: 0 });
    expect(collectDirectoryProcess(root)).toMatchObject({ kind: "exited", code: 0 });
    expect(findDirectoryProcess(root, root.pid)).toBeUndefined();
    return false;
  } finally {
    host.dispose();
  }
}

test("the owner retires a confirmed row only when retire is the literal true", async () => {
  expect(await retiredRow(true)).toBe(true);
  for (const retire of MALFORMED.concat([false, undefined])) {
    expect(await retiredRow(retire)).toBe(false);
  }
});
