import { describe, expect, test } from "bun:test";
import type { NetConnect, NetworkEgress } from "../browser/net/outbound.js";
import { ProcessEgress } from "../browser/process-broker/network-egress.js";
import type { ProcessRecord } from "../proc/table.js";

/** The one table hook the record owner uses: row removal. */
function fakeTable() {
  const listeners = new Set<(record: ProcessRecord) => void>();
  return {
    onRemove(listener: (record: ProcessRecord) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    remove(pid: number) {
      const record = { pid } as unknown as ProcessRecord;
      for (const listener of listeners) listener(record);
    },
  };
}

const connector = (): NetConnect => async () => {
  throw new Error("not dialed");
};

/** Launch `pid` as an accepted launch would: prepare, then hold. */
function launch(egress: ProcessEgress, pid: number, record: NetworkEgress | undefined) {
  const prepared = egress.prepare(pid, record);
  egress.hold(pid, prepared);
  return prepared;
}

describe("ProcessEgress", () => {
  test("a launch's record is a frozen copy the caller cannot change afterwards", () => {
    const egress = new ProcessEgress(fakeTable());
    const connect = connector();
    const supplied: { connect?: NetConnect } = { connect };
    const prepared = egress.prepare(2, supplied)!;
    supplied.connect = connector();
    expect(prepared.connect).toBe(connect);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared).not.toBe(supplied as NetworkEgress);
  });

  test("prepare publishes nothing until the launch is held", () => {
    const egress = new ProcessEgress(fakeTable());
    const first = launch(egress, 2, { connect: connector() });
    egress.prepare(2, {});
    expect(egress.of(2)).toBe(first);
  });

  test("exec keeps the held record or replaces it with an explicit one", () => {
    const egress = new ProcessEgress(fakeTable());
    const first = launch(egress, 2, { connect: connector() });
    expect(launch(egress, 2, undefined)).toBe(first);
    const replaced = launch(egress, 2, {});
    expect(replaced).not.toBe(first);
    expect(replaced?.connect).toBeUndefined();
    expect(launch(egress, 2, undefined)).toBe(replaced);
  });

  test("a spawn source keeps the record its image had, whatever the process holds later", () => {
    const egress = new ProcessEgress(fakeTable());
    const first = launch(egress, 2, { connect: connector() });
    egress.acceptImage(10, 2);
    launch(egress, 2, {});
    egress.acceptImage(11, 2);
    expect(egress.ofImage(10)).toBe(first);
    expect(egress.ofImage(11)).toEqual({});
  });

  test("an image the page never accepted confers no record", () => {
    const egress = new ProcessEgress(fakeTable());
    launch(egress, 1, { connect: connector() });
    expect(egress.ofImage(10)).toBeUndefined();
    expect(egress.prepare(3, undefined)).toBeUndefined();
  });

  test("a row's removal drops its record and its images, never another process's", () => {
    const table = fakeTable();
    const egress = new ProcessEgress(table);
    const parent = launch(egress, 2, { connect: connector() });
    egress.acceptImage(10, 2);
    egress.hold(3, egress.ofImage(10));
    table.remove(2);
    expect(egress.of(2)).toBeUndefined();
    expect(egress.ofImage(10)).toBeUndefined();
    expect(egress.of(3)).toBe(parent);
  });

  test("a settled image leaves no entry; a child admitted before keeps its record", () => {
    const table = fakeTable();
    const egress = new ProcessEgress(table);
    const first = launch(egress, 2, { connect: connector() });
    egress.acceptImage(10, 2);
    egress.hold(3, egress.ofImage(10));
    for (let imageKey = 11; imageKey < 20; imageKey++) {
      launch(egress, 2, undefined);
      egress.acceptImage(imageKey, 2);
      egress.releaseImage(imageKey - 1);
      expect(egress.imageCount).toBe(1);
    }
    expect(egress.ofImage(10)).toBeUndefined();
    expect(egress.of(3)).toBe(first);
    egress.releaseImage(19);
    expect(egress.imageCount).toBe(0);
    table.remove(2);
    expect(egress.of(3)).toBe(first);
  });
});
