import { expect, test } from "bun:test";
import { DescriptorTable, OpenDescription, type Resource } from "../core/descriptors.ts";

const rights = { rightsBase: 7n, rightsInheriting: 3n };
const file = (): Resource => ({ kind: "file", handle: 9, offset: 0, append: false });

test("virgin and final descriptions both expose zero but permit different retains", () => {
  let releases = 0;
  const owner = new OpenDescription(file(), () => releases++);
  expect(owner.references).toBe(0);
  expect(() => owner.drop()).toThrow("open description has no references");
  owner.retain();
  expect(owner.references).toBe(1);
  owner.drop();
  expect(owner.references).toBe(0);
  expect(releases).toBe(1);
  expect(() => owner.retain()).toThrow("open description is closed");
  expect(() => owner.drop()).toThrow("open description has no references");
  expect(owner.references).toBe(0);
  expect(releases).toBe(1);
});

test("nonfinal drops retain the exact resource and defer its release", () => {
  const resource = file();
  const observed: number[] = [];
  const owner = new OpenDescription(resource, () => observed.push(owner.references));
  for (let count = 1; count <= 4; count++) {
    owner.retain();
    expect(owner.references).toBe(count);
  }
  for (let count = 3; count >= 0; count--) {
    owner.drop();
    expect(owner.references).toBe(count);
    expect(owner.resource).toBe(resource);
    expect(observed).toEqual(count ? [] : [0]);
  }
});

test("final callback cannot resurrect the owner after the table slot disappears", () => {
  const table = new DescriptorTable();
  let fd = -1;
  let retained = false;
  let observedReferences = -1;
  let retainError: unknown;
  let nestedClose: boolean | undefined;
  const owner = new OpenDescription(file(), () => {
    observedReferences = owner.references;
    expect(table.get(fd)).toBeUndefined();
    nestedClose = table.close(fd);
    try {
      owner.retain();
      retained = true;
    } catch (error) {
      retainError = error;
    }
  });
  fd = table.add(owner, rights);
  expect(table.close(fd)).toBe(true);
  expect({ observedReferences, retained, nestedClose }).toEqual({
    observedReferences: 0,
    retained: false,
    nestedClose: false,
  });
  expect(retainError).toBeInstanceOf(Error);
  expect(retainError instanceof Error && retainError.message).toBe("open description is closed");
  expect(owner.references).toBe(0);
  expect(() => owner.drop()).toThrow("open description has no references");
});

test("a throwing release preserves exact error identity and irreversible final state", () => {
  const failure = { reason: "release" };
  let calls = 0;
  let receiver: unknown;
  const owner = new OpenDescription(file(), function (this: OpenDescription) {
    receiver = this;
    calls++;
    expect(owner.references).toBe(0);
    expect(() => owner.retain()).toThrow("open description is closed");
    expect(() => owner.drop()).toThrow("open description has no references");
    throw failure;
  });
  owner.retain();
  let caught: unknown;
  try {
    owner.drop();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  expect(receiver).toBe(owner);
  expect(owner.references).toBe(0);
  expect(calls).toBe(1);
  expect(() => owner.retain()).toThrow("open description is closed");
  expect(() => owner.drop()).toThrow("open description has no references");
  expect(calls).toBe(1);
});

test("dup inherit restore and renumber retain the same owner until its final binding", () => {
  const resource = file();
  const parent = new DescriptorTable();
  const child = new DescriptorTable();
  let releases = 0;
  const owner = new OpenDescription(resource, () => releases++);
  const source = parent.add(owner, { ...rights, preopen: "/" });
  const alias = parent.dup(source);
  const saved = parent.get(source)!;
  child.inherit(8, saved);
  child.restore(9, saved);
  const target = child.open(file(), 1n, 0n);
  expect(owner.references).toBe(4);
  const moved = child.get(8);
  expect(child.renumber(8, target)).toBe(true);
  expect(child.get(target)).toBe(moved);
  expect(owner.references).toBe(4);
  expect(parent.get(alias)!.resource).toBe(resource);
  expect(child.get(9)!.resource).toBe(resource);
  expect(child.get(9)!.preopen).toBe("/");
  child.get(9)!.rightsBase = 1n;
  expect(parent.get(source)!.rightsBase).toBe(7n);
  parent.dispose();
  expect(owner.references).toBe(2);
  expect(releases).toBe(0);
  child.dispose();
  expect(owner.references).toBe(0);
  expect(releases).toBe(1);
});

test("table stream release keeps late close lookup but direct owners do not auto-close", () => {
  let closes = 0;
  const resource: Resource = {
    kind: "pipe",
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: false, writable: false, hangup: true }),
    close: () => {
      closes++;
    },
  };
  const direct = new OpenDescription(resource);
  direct.retain();
  direct.drop();
  expect(closes).toBe(0);
  const table = new DescriptorTable();
  const fd = table.open(resource, 1n, 0n);
  const owner = table.get(fd)!.description;
  resource.close = () => {
    expect(owner.references).toBe(0);
    expect(() => owner.retain()).toThrow("open description is closed");
    closes += 10;
  };
  table.close(fd);
  expect(closes).toBe(10);
});
