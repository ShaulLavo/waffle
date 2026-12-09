import { describe, expect, test } from "bun:test";
import type { NetConnect, NetworkEgress } from "../browser/net/outbound.js";
import { ProcessEgress } from "../browser/process-broker/network-egress.js";
import type { ProcessRecord } from "../proc/table.js";

interface Row {
  readonly pid: number;
  readonly parentPid: number;
  readonly rootPid: number;
}

/** The two table reads the record owner makes, over plain rows. */
function fakeTable(rows: readonly Row[]) {
  const records = new Map(rows.map((row) => [row.pid, row as unknown as ProcessRecord]));
  const listeners = new Set<(record: ProcessRecord) => void>();
  return {
    get: (pid: number) => records.get(pid),
    onRemove(listener: (record: ProcessRecord) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    remove(pid: number) {
      const record = records.get(pid);
      records.delete(pid);
      if (record) for (const listener of listeners) listener(record);
    },
  };
}

const connector = (): NetConnect => async () => {
  throw new Error("not dialed");
};

// root 1 (command root, never launched) -> 2 -> 3 (host command, never launched) -> 4
const tree: readonly Row[] = [
  { pid: 1, parentPid: 0, rootPid: 1 },
  { pid: 2, parentPid: 1, rootPid: 1 },
  { pid: 3, parentPid: 2, rootPid: 1 },
  { pid: 4, parentPid: 3, rootPid: 1 },
];

describe("ProcessEgress", () => {
  test("a launch's record is a frozen copy the caller cannot change afterwards", () => {
    const egress = new ProcessEgress(fakeTable(tree));
    const connect = connector();
    const supplied: { connect?: NetConnect } = { connect };
    const bound = egress.bind(2, supplied)!;
    supplied.connect = connector();
    expect(bound.connect).toBe(connect);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(bound).not.toBe(supplied as NetworkEgress);
  });

  test("a child inherits from its nearest launched ancestor; exec keeps or replaces", () => {
    const egress = new ProcessEgress(fakeTable(tree));
    const parent = egress.bind(2, { connect: connector() });
    expect(egress.bind(4, undefined)).toBe(parent);
    expect(egress.bind(4, undefined)).toBe(parent);
    const replaced = egress.bind(4, {});
    expect(replaced).not.toBe(parent);
    expect(replaced?.connect).toBeUndefined();
    expect(egress.bind(4, undefined)).toBe(replaced);
  });

  test("a process under a root nobody launched with egress has none", () => {
    const egress = new ProcessEgress(fakeTable(tree));
    expect(egress.bind(2, undefined)).toBeUndefined();
    expect(egress.bind(4, undefined)).toBeUndefined();
  });

  test("records leave with their table row; a reaped parent falls back to the root's", () => {
    const table = fakeTable([
      { pid: 1, parentPid: 0, rootPid: 1 },
      { pid: 2, parentPid: 1, rootPid: 1 },
      { pid: 3, parentPid: 2, rootPid: 1 },
    ]);
    const egress = new ProcessEgress(table);
    const root = egress.bind(1, { connect: connector() });
    egress.bind(2, { connect: connector() });
    table.remove(2);
    expect(egress.of(2)).toBeUndefined();
    expect(egress.bind(3, undefined)).toBe(root);
  });
});
