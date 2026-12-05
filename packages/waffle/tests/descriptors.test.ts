import { expect, test } from "bun:test";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  type Resource,
} from "../core/descriptors";

const rights = { rightsBase: 7n, rightsInheriting: 3n };
test("duplicates share file offset and flags but not capability rights", () => {
  const table = new DescriptorTable();
  const file: Extract<Resource, { kind: "file" }> = {
    kind: "file",
    handle: 9,
    offset: 0,
    append: false,
  };
  const description = new OpenDescription(file);
  const fd = table.add(description, rights);
  const dup = table.dup(fd);
  file.offset = 17;
  table.get(dup)!.rightsBase = 1n;
  expect(table.get(dup)!.description.resource).toBe(file);
  expect(file.offset).toBe(17);
  expect(table.get(fd)!.rightsBase).toBe(7n);
  expect(description.references).toBe(2);
});
test("last close releases resource, including renumber replacement and table disposal", () => {
  let closed = 0;
  const resource = () =>
    new OpenDescription(
      {
        kind: "pipe",
        read() {
          return 0;
        },
        write() {
          return 0;
        },
        readiness() {
          return { readable: false, writable: false, hangup: true };
        },
      },
      () => closed++,
    );
  const table = new DescriptorTable();
  const a = resource();
  const b = resource();
  const fd = table.add(a, rights);
  const dup = table.dup(fd);
  const target = table.add(b, rights);
  expect(table.renumber(fd, target)).toBe(true);
  expect(b.references).toBe(0);
  expect(closed).toBe(1);
  expect(a.references).toBe(2);
  expect(table.renumber(target, target)).toBe(true);
  expect(a.references).toBe(2);
  table.close(dup);
  expect(closed).toBe(1);
  table.dispose();
  expect(closed).toBe(2);
  expect(table.close(target)).toBe(false);
});
test("inheritance retains before the parent can close and owns independent rights", () => {
  let closed = 0;
  const parent = new DescriptorTable();
  const child = new DescriptorTable();
  const description = new OpenDescription({ kind: "directory", handle: 3 }, () => closed++);
  const fd = parent.add(description, rights);
  child.inherit(8, parent.get(fd)!);
  parent.close(fd);
  expect(description.references).toBe(1);
  expect(closed).toBe(0);
  child.dispose();
  expect(closed).toBe(1);
});
function pipeDescription(onRelease?: () => void): OpenDescription {
  return new OpenDescription(
    {
      kind: "pipe",
      read() {
        return 0;
      },
      write() {
        return 0;
      },
      readiness() {
        return { readable: false, writable: false, hangup: true };
      },
    },
    onRelease,
  );
}
test("close-on-exec is an own boolean on every binding, read only through the table", () => {
  const table = new DescriptorTable();
  const plain = table.add(pipeDescription(), rights);
  const flagged = table.add(pipeDescription(), { ...rights, cloexec: true });
  const copy = table.dup(flagged);
  const exact = table.dupTo(flagged, 30, false);
  for (const fd of [plain, flagged, copy, exact])
    expect(Object.getOwnPropertyDescriptor(table.get(fd)!, "cloexec")?.value).toBeBoolean();
  expect([plain, flagged, copy, exact].map((fd) => table.closeOnExec(fd))).toEqual([
    false,
    true,
    false,
    false,
  ]);
  expect(table.closeOnExec(99)).toBeUndefined();
});
test("dup2 binds the duplicate before the replaced binding's cleanup observes the table", () => {
  const table = new DescriptorTable();
  const source = table.add(pipeDescription(), rights);
  const seen: string[] = [];
  const replacedDescription = pipeDescription(() => {
    seen.push(`release:${table.get(5)?.description === table.get(source)!.description}`);
  });
  table.addAt(5, replacedDescription, rights);
  table.setOnClose((closed) => {
    seen.push(`hook:${closed.description === replacedDescription}`);
    seen.push(`bound:${table.get(5)?.description === table.get(source)!.description}`);
  });
  expect(table.dupTo(source, 5, true)).toBe(5);
  expect(seen).toEqual(["hook:true", "bound:true", "release:true"]);
  expect(table.closeOnExec(5)).toBe(true);
  expect(replacedDescription.references).toBe(0);
  table.setOnClose(undefined);
  table.dispose();
});
test("a failing close hook still releases the replaced binding and the duplicate succeeds", () => {
  const table = new DescriptorTable();
  const source = table.add(pipeDescription(), rights);
  let released = 0;
  const replacedDescription = pipeDescription(() => {
    released++;
    throw new Error("release failed");
  });
  table.addAt(7, replacedDescription, rights);
  table.setOnClose(() => {
    throw new Error("close hook failed");
  });
  expect(table.dupTo(source, 7, false)).toBe(7);
  expect(released).toBe(1);
  expect(replacedDescription.references).toBe(0);
  expect(table.get(7)!.description).toBe(table.get(source)!.description);
  table.setOnClose(undefined);
  let failure: unknown;
  try {
    table.dispose();
  } catch (error) {
    failure = error;
  }
  expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual([
    "close hook failed",
    "release failed",
  ]);
});
test("F_DUPFD returns EMFILE for a valid minimum with no free descriptor above it", () => {
  const table = new DescriptorTable();
  const source = table.add(pipeDescription(), rights);
  expect(table.dupFrom(source, MAX_DESCRIPTOR, false)).toBe(MAX_DESCRIPTOR);
  expect(table.dupFrom(source, MAX_DESCRIPTOR, false)).toBe(-33);
  // Lower descriptors stay allocatable.
  expect(table.dupFrom(source, 0, false)).toBe(1);
  expect(table.dupFrom(99, 0, false)).toBe(-8);
});
test("plain dup reuses the lowest closed descriptor from the allocator cursor", () => {
  const table = new DescriptorTable();
  const source = table.add(pipeDescription(), rights);
  for (let fd = 1; fd < 6; fd++) expect(table.dup(source)).toBe(fd);
  table.close(2);
  expect(table.dup(source)).toBe(2);
  expect(table.dup(source)).toBe(6);
  expect(table.dupFrom(source, 4, false)).toBe(7);
});
