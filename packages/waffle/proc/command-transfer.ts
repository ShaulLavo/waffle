import {
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  encodeUtf8Prefix,
  decodeUtf8,
  objectFreeze,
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
const HEADER_WORDS = HEADER_BYTES / Int32ArrayConstructor.BYTES_PER_ELEMENT;

interface TransferSource extends DirectoryHandle {
  readonly commandTransfer?: SharedArrayBuffer;
  readonly generation: number;
}

export function commandTransferBytes(directory: SharedArrayBuffer): number {
  return (
    EXEC_WORDS_OFFSET + directoryCapacity(directory) * BigInt64ArrayConstructor.BYTES_PER_ELEMENT
  );
}

/** One incarnation-tagged handoff per process slot, allocated only for a command root. */
export function commandExecTransfer(source: TransferSource): TaggedCells | undefined {
  const buffer = source.commandTransfer;
  if (!buffer) return;
  const offset = EXEC_WORDS_OFFSET + source.slot * BigInt64ArrayConstructor.BYTES_PER_ELEMENT;
  return new TaggedCells(
    new BigInt64ArrayConstructor(buffer, offset, 1),
    source.pid,
    directoryProcessValidity(source),
  );
}

export function initializeCommandExec(source: TransferSource): void {
  const handoff = commandExecTransfer(source);
  if (handoff) atomicsStore(handoff.cells, 0, packedControl(source.pid, 0));
}

/** Int32 word indexes of the command transfer header. */
const TransferWord = objectFreeze({
  OPERATION: 0,
  PID: 1,
  GENERATION: 2,
  TARGET: 3,
  LENGTH: 4,
} as const);
/** Values of `TransferWord.OPERATION`: `EXEC` is the only failure a command transfer records,
 * an exec handoff that could not be released. */
const TransferOperation = objectFreeze({ NONE: 0, CLAIMING: -1, EXEC: 2 } as const);

/** Publication stays inside the producer's filesystem fence, even if no message was sent. */
export function recordCommandTransferFailure(
  source: TransferSource,
  target: number,
  error: unknown,
): void {
  const buffer = source.commandTransfer;
  if (!buffer) return;
  const words = new Int32ArrayConstructor(buffer, 0, HEADER_WORDS);
  if (
    atomicsCompareExchange(
      words,
      TransferWord.OPERATION,
      TransferOperation.NONE,
      TransferOperation.CLAIMING,
    ) !== TransferOperation.NONE
  )
    return;
  atomicsStore(words, TransferWord.PID, source.pid);
  atomicsStore(words, TransferWord.GENERATION, source.generation);
  atomicsStore(words, TransferWord.TARGET, target);
  try {
    const bytes = encodeUtf8Prefix(describeStartError(error), DIAGNOSTIC_BYTES);
    typedArraySet(new Uint8ArrayConstructor(buffer, HEADER_BYTES), bytes);
    atomicsStore(words, TransferWord.LENGTH, typedArrayLength(bytes));
  } finally {
    atomicsStore(words, TransferWord.OPERATION, TransferOperation.EXEC);
    wakeDirectory(source.directory);
  }
}

export function commandTransferFailed(buffer: SharedArrayBuffer | undefined): boolean {
  return (
    buffer !== undefined &&
    atomicsLoad(new Int32ArrayConstructor(buffer, 0, 1), TransferWord.OPERATION) !==
      TransferOperation.NONE
  );
}

export function readCommandTransferFailure(buffer: SharedArrayBuffer) {
  const words = new Int32ArrayConstructor(buffer, 0, HEADER_WORDS);
  const operation = atomicsLoad(words, TransferWord.OPERATION);
  if (operation <= TransferOperation.NONE) return;
  const pid = atomicsLoad(words, TransferWord.PID);
  const generation = atomicsLoad(words, TransferWord.GENERATION);
  const target = atomicsLoad(words, TransferWord.TARGET);
  const length = atomicsLoad(words, TransferWord.LENGTH);
  const cause = decodeUtf8(new Uint8ArrayConstructor(buffer, HEADER_BYTES, length));
  const error = new Error(
    `Exec transfer for process ${pid} image ${target} could not be released`,
    {
      cause: new Error(cause),
    },
  );
  return { pid, generation, target, error };
}
