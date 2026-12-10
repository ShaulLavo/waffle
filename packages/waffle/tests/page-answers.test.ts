import { expect, test } from "bun:test";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
import {
  CursorEventType,
  KernelRequestType,
  PipeRingEventType,
  type KernelWorkerRequest,
} from "../vfs/worker/protocol.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";

// The page answers each of the kernel's requests exactly once, as a request of its own, even when
// building the answer fails: a request the page never answered would leave its kernel waiter
// waiting until the kernel stops.

/** Generous: it only turns a hang into a failure. */
const HANG_CAP_MS = 5_000;
/** Long enough for a duplicate answer to arrive after the first. */
const SETTLE_MS = 50;

interface Answer {
  readonly request: number;
  readonly value: unknown;
}

function answerRecordingKernel() {
  const answers: Answer[] = [];
  const Kernel = kernelWorkerClass();
  class AnswerRecordingKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === KernelRequestType.ANSWER_PAGE_REQUEST) {
        answers.push({ request: message.request, value: message.value });
      }
      super.postMessage(message);
    }
  }
  return { worker: new AnswerRecordingKernel(), answers };
}

async function eventuallyLength(list: readonly unknown[], length: number): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS;
  while (list.length < length && Date.now() < deadline) await Bun.sleep(5);
  expect(list).toHaveLength(length);
}

test(
  "the page answers a request whose answer throws or rejects once, with undefined",
  async () => {
    const { worker, answers } = answerRecordingKernel();
    const client = await VfsWorkerHostClient.open(
      { mounts: [{ at: "/", type: "tmpfs" }] },
      { worker: worker as unknown as Worker },
    );
    try {
      await client.serveKernelEndpoints({
        map: () => {
          throw new Error("map failed");
        },
        create: () => undefined,
        unmap() {},
        fault() {},
        cursor: () => Promise.reject(new Error("cursor failed")),
        cursorReleased() {},
        terminalReleased() {},
      });
      worker.deliver({ type: PipeRingEventType.REQUEST, pipeId: "p", installer: 1, request: 1 });
      worker.deliver({ type: CursorEventType.REQUEST, cursor: "c", installer: 1, request: 2 });
      await eventuallyLength(answers, 2);
      await Bun.sleep(SETTLE_MS);
      expect(answers.toSorted((left, right) => left.request - right.request)).toEqual([
        { request: 1, value: undefined },
        { request: 2, value: undefined },
      ]);
    } finally {
      await client.dispose();
    }
  },
  HANG_CAP_MS * 2,
);

test(
  "the page answers each request with what its server gives, once",
  async () => {
    const { worker, answers } = answerRecordingKernel();
    const client = await VfsWorkerHostClient.open(
      { mounts: [{ at: "/", type: "tmpfs" }] },
      { worker: worker as unknown as Worker },
    );
    const cell = new SharedArrayBuffer(8);
    try {
      await client.serveKernelEndpoints({
        map: () => Promise.resolve(undefined),
        create: () => undefined,
        unmap() {},
        fault() {},
        cursor: () => Promise.resolve(cell),
        cursorReleased() {},
        terminalReleased() {},
      });
      worker.deliver({ type: CursorEventType.REQUEST, cursor: "c", installer: 1, request: 3 });
      await eventuallyLength(answers, 1);
      await Bun.sleep(SETTLE_MS);
      expect(answers).toEqual([{ request: 3, value: cell }]);
    } finally {
      await client.dispose();
    }
  },
  HANG_CAP_MS * 2,
);

test(
  "an answer whose send throws goes as undefined, once",
  async () => {
    const answers: Answer[] = [];
    const Kernel = kernelWorkerClass();
    let refusals = 1;
    class RefusingKernel extends Kernel {
      override postMessage(message: KernelWorkerRequest): void {
        if (message.type === KernelRequestType.ANSWER_PAGE_REQUEST) {
          // The first answer cannot be sent, as a value that does not clone cannot.
          if (refusals-- > 0) throw new DOMException("could not clone", "DataCloneError");
          answers.push({ request: message.request, value: message.value });
        }
        super.postMessage(message);
      }
    }
    const worker = new RefusingKernel();
    const client = await VfsWorkerHostClient.open(
      { mounts: [{ at: "/", type: "tmpfs" }] },
      { worker: worker as unknown as Worker },
    );
    try {
      await client.serveKernelEndpoints({
        map: () => Promise.resolve(undefined),
        create: () => undefined,
        unmap() {},
        fault() {},
        cursor: () => Promise.resolve(new SharedArrayBuffer(8)),
        cursorReleased() {},
        terminalReleased() {},
      });
      worker.deliver({ type: CursorEventType.REQUEST, cursor: "c", installer: 1, request: 7 });
      await eventuallyLength(answers, 1);
      await Bun.sleep(SETTLE_MS);
      expect(answers).toEqual([{ request: 7, value: undefined }]);
    } finally {
      await client.dispose();
    }
  },
  HANG_CAP_MS * 2,
);
