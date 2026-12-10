import {
  elapsedFrom,
  Field,
  MAX_VALUE,
  OperationCells,
  operationClock,
  Result,
  type ResultCode,
  type ResultName,
} from "./cells.js";
import type { GuestOperationBinding } from "./protocol.js";

export interface OperationWriter {
  begin(): void;
  settle(result: ResultName): void;
}

const staleCapture = new Error("Operation capture was retired");

function resultCountField(result: ResultCode): number {
  if (result === Result.completed) return Field.completed;
  return result <= Result.processStop ? Field.cancelled : Field.failed;
}

class Writer implements OperationWriter {
  #sequence: number;
  #started: number | undefined;
  constructor(
    readonly cells: OperationCells,
    readonly origin: number,
  ) {
    const previous = cells.read(Field.sequence);
    this.#sequence = previous !== undefined && previous % 2 === 0 ? previous : MAX_VALUE;
  }
  begin(): void {
    // Both begin and settlement use an odd and an even sequence value.
    if (this.#started !== undefined || this.#sequence > MAX_VALUE - 5) return;
    try {
      const started = operationClock();
      if (!this.open()) return;
      this.put(Field.started, elapsedFrom(this.origin, started));
      this.put(Field.active, 1);
      this.close();
      this.#started = started;
    } catch {
      this.#sequence = MAX_VALUE;
    }
  }
  settle(result: ResultName): void {
    const started = this.#started;
    if (started === undefined) return;
    this.#started = undefined;
    this.finish(Result[result], started);
  }
  private finish(result: ResultCode, started: number): void {
    try {
      if (!this.open()) return;
      const count = resultCountField(result);
      const previous = this.cells.read(count);
      if (previous === undefined) throw staleCapture;
      this.put(count, previous === MAX_VALUE ? previous : previous + 1);
      this.put(Field.result, result);
      this.put(Field.duration, elapsedFrom(started));
      this.put(Field.active, 0);
      this.close();
    } catch {
      this.#sequence = MAX_VALUE;
    }
  }
  private open(): boolean {
    if (this.#sequence >= MAX_VALUE - 1) return false;
    this.put(Field.sequence, ++this.#sequence);
    return true;
  }
  private close(): void {
    this.put(Field.sequence, ++this.#sequence);
  }
  private put(field: number, value: number): void {
    if (!this.cells.write(field, value)) throw staleCapture;
  }
}

export function createOperationWriters(binding: GuestOperationBinding) {
  return { pipe: new Writer(new OperationCells(binding), binding.origin) };
}
