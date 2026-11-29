import type { ProcessTable } from "../../proc/table.js";
import {
  createTerminalOutput,
  TerminalOutputBudget,
  type TerminalOutputDelivery,
  type TerminalOutputReader,
} from "../terminal-output.js";
import type { RuntimeRootOptions } from "../process-broker.js";

/** Root destinations own their readers' accepted bytes until those bytes are delivered. */
export class TerminalOutputs {
  readonly #destinations = new Map<number, TerminalOutputDelivery | undefined>();
  readonly #budgets = new Map<number, TerminalOutputBudget>();

  constructor(
    private readonly options: { readonly table: ProcessTable },
    private readonly suspended: () => boolean,
    private readonly report: (error: unknown) => void,
  ) {}

  register(rootPid: number, output: TerminalOutputDelivery | undefined): void {
    this.#destinations.set(rootPid, output);
  }

  open(rootPid: number): TerminalOutputReader {
    const output = createTerminalOutput();
    let budget = this.#budgets.get(rootPid);
    if (!budget) this.#budgets.set(rootPid, (budget = new TerminalOutputBudget()));
    budget.readers.add(output);
    return output;
  }

  pending(rootPid: number): number | undefined {
    return this.#budgets.get(rootPid)?.pending();
  }

  get rootCount(): number {
    return this.#destinations.size;
  }

  snapshot(rootPid: number): { readers: number; pending: number; available: number } | undefined {
    const budget = this.#budgets.get(rootPid);
    if (!budget) return;
    return {
      readers: budget.readers.size,
      pending: budget.pending(),
      available: budget.available(),
    };
  }

  clear(): void {
    this.#destinations.clear();
    this.#budgets.clear();
  }

  service(rootPid: number): void {
    const budget = this.#budgets.get(rootPid);
    if (!budget || this.suspended()) return;
    const destination = this.forProcess(rootPid);
    try {
      budget.service(destination ?? ((_target, data) => data.length));
    } catch (error) {
      this.report(error);
    }
    if (!budget.readers.size) this.#budgets.delete(rootPid);
  }
  retire(rootPid: number): void {
    this.#destinations.delete(rootPid);
    const budget = this.#budgets.get(rootPid);
    this.#budgets.delete(rootPid);
    const pending = budget?.pending();
    // The destination is gone. Say so instead of dropping accepted bytes silently.
    if (pending)
      this.report(
        new Error(`root ${rootPid} retired with ${pending} terminal output bytes undelivered`),
      );
  }
  forProcess(pid: number): TerminalOutputDelivery | undefined {
    const rootPid = this.options.table.get(pid)?.rootPid;
    if (rootPid !== undefined && this.#destinations.has(rootPid))
      return this.#destinations.get(rootPid);
    for (;;) {
      if (this.#destinations.has(pid)) return this.#destinations.get(pid);
      const parent = this.options.table.parentOf(pid);
      if (!parent) return undefined;
      pid = parent;
    }
  }
}

export function rootOutput(options: RuntimeRootOptions): TerminalOutputDelivery | undefined {
  const { output, tryOutput } = options;
  if (output && tryOutput) throw new TypeError("root output and tryOutput are exclusive");
  if (tryOutput) return (target, data) => tryOutput(target, data);
  if (!output) return undefined;
  return (target, data) => {
    output(target, data);
    return data.length;
  };
}
