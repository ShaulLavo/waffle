import {
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  encodeUtf8Prefix,
  decodeUtf8,
  typedArraySet,
  typedArrayLength,
} from "./intrinsics.js";
import { packedControl, TaggedCells } from "./control.js";
import {
  directoryCapacity,
  directoryProcessValidity,
  wakeDirectory,
  type DirectoryHandle,
} from "./directory.js";
import { describeStartError } from "./start-diagnostic.js";

const HEADER_BYTES = 24;
const DIAGNOSTIC_BYTES = 1024;
const EXEC_WORDS_OFFSET = HEADER_BYTES + DIAGNOSTIC_BYTES;

interface TransferSource extends DirectoryHandle {
  readonly commandTransfer?: SharedArrayBuffer;
  readonly generation: number;
}

export function commandTransferBytes(directory: SharedArrayBuffer): number {
  return EXEC_WORDS_OFFSET + directoryCapacity(directory) * 8;
}

/** One incarnation-tagged handoff per process slot, allocated only for a command root. */
export function commandExecTransfer(source: TransferSource): TaggedCells | undefined {
  const buffer = source.commandTransfer;
  if (!buffer) return;
  return new TaggedCells(
    new BigInt64ArrayConstructor(buffer, EXEC_WORDS_OFFSET + source.slot * 8, 1),
    source.pid,
    directoryProcessValidity(source),
  );
}

export function initializeCommandExec(source: TransferSource): void {
  const handoff = commandExecTransfer(source);
  if (handoff) atomicsStore(handoff.cells, 0, packedControl(source.pid, 0));
}

/** The only failure a command transfer records: an exec handoff that could not be released. */
const EXEC_FAILURE = 2;

/** Publication stays inside the producer's filesystem fence, even if no message was sent. */
export function recordCommandTransferFailure(
  source: TransferSource,
  target: number,
  error: unknown,
): void {
  const buffer = source.commandTransfer;
  if (!buffer) return;
  const words = new Int32ArrayConstructor(buffer, 0, HEADER_BYTES / 4);
  if (atomicsCompareExchange(words, 0, 0, -1) !== 0) return;
  atomicsStore(words, 1, source.pid);
  atomicsStore(words, 2, source.generation);
  atomicsStore(words, 3, target);
  try {
    const bytes = encodeUtf8Prefix(describeStartError(error), DIAGNOSTIC_BYTES);
    typedArraySet(new Uint8ArrayConstructor(buffer, HEADER_BYTES), bytes);
    atomicsStore(words, 4, typedArrayLength(bytes));
  } finally {
    atomicsStore(words, 0, EXEC_FAILURE);
    wakeDirectory(source.directory);
  }
}

export function commandTransferFailed(buffer: SharedArrayBuffer | undefined): boolean {
  return buffer !== undefined && atomicsLoad(new Int32ArrayConstructor(buffer, 0, 1), 0) !== 0;
}

export function readCommandTransferFailure(buffer: SharedArrayBuffer) {
  const words = new Int32ArrayConstructor(buffer, 0, HEADER_BYTES / 4);
  const operation = atomicsLoad(words, 0);
  if (operation <= 0) return;
  const pid = atomicsLoad(words, 1);
  const generation = atomicsLoad(words, 2);
  const target = atomicsLoad(words, 3);
  const length = atomicsLoad(words, 4);
  const cause = decodeUtf8(new Uint8ArrayConstructor(buffer, HEADER_BYTES, length));
  const error = new Error(
    `Exec transfer for process ${pid} image ${target} could not be released`,
    {
      cause: new Error(cause),
    },
  );
  return { kind: "exec" as const, pid, generation, target, error };
}
