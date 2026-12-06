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
test("no inherited accessor ever receives a binding, preopen or ordinary", () => {
  const receivers: unknown[] = [];
  const keys = ["preopen", "cloexec"];
  for (const key of keys)
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      get() {
        receivers.push(this);
        return "/";
      },
      set() {
        receivers.push(this);
      },
    });
  try {
    const table = new DescriptorTable();
    const directory: Resource = { kind: "directory", handle: 1 };
    const preopen = table.open(directory, 7n, 3n, undefined, "/");
    const ordinary = table.add(pipeDescription(), rights);
    const copy = table.dup(ordinary);
    const exact = table.dupTo(preopen, 9, true);
    table.restore(12, table.get(preopen)!);
    table.inherit(13, table.get(ordinary)!);
    table.setCloexec(ordinary, true);
    expect(table.rootPreopen()?.preopen).toBe("/");
    expect(table.inheritable()).toEqual([ordinary, copy, exact, 13]);
    expect([preopen, ordinary, copy, exact, 12, 13].map((fd) => table.closeOnExec(fd))).toEqual([
      false,
      true,
      false,
      true,
      false,
      false,
    ]);
    for (const fd of [preopen, ordinary, copy, exact, 12, 13]) {
      const binding = table.get(fd)!;
      for (const key of keys) expect(Object.hasOwn(binding, key)).toBe(true);
    }
    expect(table.get(12)!.preopen).toBe("/");
    expect(table.get(ordinary)!.preopen).toBeUndefined();
  } finally {
    for (const key of keys) delete (Object.prototype as Record<string, unknown>)[key];
  }
  expect(receivers).toEqual([]);
});
test("an allocation that excludes a free descriptor leaves it to the next lowest-free call", () => {
  const table = new DescriptorTable();
  const source = table.add(pipeDescription(), rights);
  expect(table.add(pipeDescription(), rights, 1)).toBe(2);
  expect(table.dupFrom(source, 0, false)).toBe(1);
  expect(table.dup(source)).toBe(3);
});
test("a failed excluded allocation leaves the cursor on the lowest free descriptor", () => {
  const table = new DescriptorTable();
  const source = table.add(pipeDescription(), rights);
  const released = pipeDescription();
  released.retain();
  released.drop();
  expect(() => table.add(released, rights, 1)).toThrow("open description is closed");
  expect(table.get(1)).toBeUndefined();
  expect(table.get(2)).toBeUndefined();
  expect(table.dupFrom(source, 0, false)).toBe(1);
  expect(table.dup(source)).toBe(2);
});
// Each inherited value would turn one attribute on if it were read from the prototype chain:
// "/" for preopen and true for close-on-exec.
for (const inherited of ["/", true])
  test(`accessor inputs read as absent when Object.prototype.value is ${inherited}`, () => {
    const calls: string[] = [];
    const input = { rightsBase: 7n, rightsInheriting: 3n };
    for (const key of ["preopen", "cloexec"])
      Object.defineProperty(input, key, {
        enumerable: true,
        get() {
          calls.push(key);
          return key === "preopen" ? "/" : true;
        },
      });
    Object.defineProperty(Object.prototype, "value", {
      configurable: true,
      writable: true,
      value: inherited,
    });
    try {
      const table = new DescriptorTable();
      const fd = table.add(pipeDescription(), input);
      expect(table.closeOnExec(fd)).toBe(false);
      expect(Object.getOwnPropertyDescriptor(table.get(fd)!, "preopen")?.value).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).value;
    }
    expect(calls).toEqual([]);
  });
/** A description whose `retain` runs `onRetain` first, as reentrant outside code would. */
function reentrantDescription(onRetain: () => void): OpenDescription {
  class Reentrant extends OpenDescription {
    override retain(): void {
      onRetain();
      super.retain();
    }
  }
  return new Reentrant({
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
  });
}
test("a close below the scan start during an insertion keeps the cursor on the freed slot", () => {
  const table = new DescriptorTable();
  table.add(pipeDescription(), rights);
  const other = table.add(pipeDescription(), rights);
  expect(
    table.add(
      reentrantDescription(() => table.close(0)),
      rights,
    ),
  ).toBe(2);
  expect(table.get(0)).toBeUndefined();
  expect(table.dupFrom(other, 0, false)).toBe(0);
});
test("a close at the scan start during an insertion keeps the cursor on the freed slot", () => {
  const table = new DescriptorTable();
  table.addAt(1, pipeDescription(), rights);
  const source = table.addAt(0, pipeDescription(), rights);
  // Binding fd 0 moves the cursor only to the open fd 1, where the next scan starts.
  expect(
    table.add(
      reentrantDescription(() => table.close(1)),
      rights,
    ),
  ).toBe(2);
  expect(table.get(1)).toBeUndefined();
  expect(table.dupFrom(source, 0, false)).toBe(1);
});
test("a binding installed at the target during retain is neither overwritten nor leaked", () => {
  const table = new DescriptorTable();
  table.add(pipeDescription(), rights);
  const installed = pipeDescription();
  const inserting = reentrantDescription(() => table.addAt(1, installed, rights));
  expect(() => table.add(inserting, rights)).toThrow("descriptor 1 is already open");
  expect(table.get(1)!.description).toBe(installed);
  expect(installed.references).toBe(1);
  expect(inserting.references).toBe(0);
});
/** Numeric descriptor lookups per allocation for one workload, counted in a fresh process. */
async function allocationLookups(workload: string, size: number): Promise<number> {
  const child = Bun.spawn(
    [process.execPath, `${import.meta.dir}/fixtures/descriptor-lookups.ts`, workload, `${size}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(status, errors).toBe(0);
  return Number(output);
}
// The sequential workload makes `size` dups after an exact bind of fd 1; the reuse workload
// closes and dups fd 1 with fds 0 through `size` open. An allocation that rescans open
// descriptors costs more as `size` doubles; a linear one costs the same.
for (const workload of ["sequential", "reuse"])
  test(`${workload} allocation lookups per call stay flat as open descriptors double`, async () => {
    const half = await allocationLookups(workload, 500);
    const full = await allocationLookups(workload, 1000);
    expect(full).toBeLessThan(half + 1);
  });
test("dup2 replaces a target installed while the source was retained, releasing each once", () => {
  const table = new DescriptorTable();
  let onRetain = () => {};
  const shared = reentrantDescription(() => onRetain());
  const source = table.add(shared, rights);
  const original = pipeDescription();
  const installed = pipeDescription();
  table.addAt(5, original, rights);
  onRetain = () => {
    onRetain = () => {};
    table.close(5);
    table.addAt(5, installed, rights);
  };
  expect(table.dupTo(source, 5, false)).toBe(5);
  expect(table.get(5)!.description).toBe(shared);
  expect(shared.references).toBe(2);
  expect(original.references).toBe(0);
  expect(installed.references).toBe(0);
  table.dispose();
});
for (const method of ["inherit", "restore"] as const) {
  test(`${method} keeps the source description it retained when target cleanup changes it`, () => {
    const parent = new DescriptorTable();
    const retained = pipeDescription();
    const source = { ...parent.get(parent.add(retained, rights))! };
    const swapped = pipeDescription();
    const table = new DescriptorTable();
    table.addAt(9, pipeDescription(), rights);
    table.setOnClose(() => {
      table.setOnClose(undefined);
      source.description = swapped;
    });
    table[method](9, source);
    expect(table.get(9)!.description).toBe(retained);
    expect(retained.references).toBe(2);
    expect(swapped.references).toBe(0);
  });
  test(`${method} keeps a target installed by the replaced binding's close hook`, () => {
    const parent = new DescriptorTable();
    const incoming = pipeDescription();
    const source = parent.get(parent.add(incoming, rights))!;
    const installed = pipeDescription();
    const table = new DescriptorTable();
    table.addAt(9, pipeDescription(), rights);
    table.setOnClose(() => {
      table.setOnClose(undefined);
      table.addAt(9, installed, rights);
    });
    expect(() => table[method](9, source)).toThrow("descriptor 9 is already open");
    expect(table.get(9)!.description).toBe(installed);
    expect(installed.references).toBe(1);
    expect(incoming.references).toBe(1);
  });
  test(`${method} releases both descriptions when the replaced binding's close hook throws`, () => {
    const table = new DescriptorTable();
    let incomingReleased = 0;
    let replacedReleased = 0;
    const incoming = pipeDescription(() => {
      incomingReleased++;
    });
    const replaced = pipeDescription(() => {
      replacedReleased++;
    });
    const sourceFd = table.addAt(0, incoming, rights);
    table.addAt(9, replaced, rights);
    table.setOnClose(() => {
      throw new Error("close hook failed");
    });
    expect(() => table[method](9, table.get(sourceFd)!)).toThrow("close hook failed");
    expect(table.get(9)).toBeUndefined();
    expect(replaced.references).toBe(0);
    expect(replacedReleased).toBe(1);
    expect(incoming.references).toBe(1);
    expect(incomingReleased).toBe(0);
    table.setOnClose(undefined);
    table.dispose();
    expect(incoming.references).toBe(0);
    expect(incomingReleased).toBe(1);
  });
  test(`${method} releases the incoming retain when the replaced binding's release throws`, () => {
    const table = new DescriptorTable();
    let incomingReleased = 0;
    let replacedReleased = 0;
    const incoming = pipeDescription(() => {
      incomingReleased++;
    });
    const replaced = pipeDescription(() => {
      replacedReleased++;
      throw new Error("release failed");
    });
    const sourceFd = table.addAt(0, incoming, rights);
    table.addAt(9, replaced, rights);
    expect(() => table[method](9, table.get(sourceFd)!)).toThrow("release failed");
    expect(table.get(9)).toBeUndefined();
    expect(replaced.references).toBe(0);
    expect(replacedReleased).toBe(1);
    expect(incoming.references).toBe(1);
    table.dispose();
    expect(incoming.references).toBe(0);
    expect(incomingReleased).toBe(1);
  });
  test(`${method} surfaces close, replaced-release, and rollback-release errors without leaking`, () => {
    const table = new DescriptorTable();
    let incomingReleased = 0;
    let replacedReleased = 0;
    const incoming = pipeDescription(() => {
      incomingReleased++;
      throw new Error("incoming release failed");
    });
    const replaced = pipeDescription(() => {
      replacedReleased++;
      throw new Error("replaced release failed");
    });
    table.addAt(9, replaced, rights);
    table.setOnClose(() => {
      throw new Error("close hook failed");
    });
    let thrown: unknown;
    try {
      table[method](9, {
        description: incoming,
        resource: incoming.resource,
        rightsBase: rights.rightsBase,
        rightsInheriting: rights.rightsInheriting,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    const outer = thrown instanceof AggregateError ? thrown.errors : [];
    expect(outer.length).toBe(2);
    expect(outer[0]).toBeInstanceOf(AggregateError);
    const inner = outer[0] instanceof AggregateError ? outer[0].errors : [];
    expect(inner.map((error: Error) => error.message)).toEqual([
      "close hook failed",
      "replaced release failed",
    ]);
    expect(outer[1]).toBeInstanceOf(Error);
    expect((outer[1] as Error).message).toBe("incoming release failed");
    expect(table.get(9)).toBeUndefined();
    expect(replaced.references).toBe(0);
    expect(replacedReleased).toBe(1);
    expect(incoming.references).toBe(0);
    expect(incomingReleased).toBe(1);
  });
  test(`${method} preserves a competing target installed before a throwing close hook`, () => {
    const table = new DescriptorTable();
    const incoming = pipeDescription();
    const replaced = pipeDescription();
    const installed = pipeDescription();
    const sourceFd = table.addAt(0, incoming, rights);
    table.addAt(9, replaced, rights);
    table.setOnClose(() => {
      table.setOnClose(undefined);
      table.addAt(9, installed, rights);
      throw new Error("close hook failed");
    });
    expect(() => table[method](9, table.get(sourceFd)!)).toThrow("close hook failed");
    expect(table.get(9)!.description).toBe(installed);
    expect(installed.references).toBe(1);
    expect(replaced.references).toBe(0);
    expect(incoming.references).toBe(1);
    table.dispose();
    expect(installed.references).toBe(0);
    expect(incoming.references).toBe(0);
  });
}
test("close and dispose drop descriptions even when the close hook throws", () => {
  const table = new DescriptorTable();
  let firstReleased = 0;
  let secondReleased = 0;
  const first = pipeDescription(() => {
    firstReleased++;
    throw new Error("first release failed");
  });
  const second = pipeDescription(() => {
    secondReleased++;
  });
  const fd1 = table.add(first, rights);
  table.add(second, rights);
  table.setOnClose(() => {
    throw new Error("close hook failed");
  });
  let closeError: unknown;
  try {
    table.close(fd1);
  } catch (error) {
    closeError = error;
  }
  expect(closeError).toBeInstanceOf(AggregateError);
  const closeMessages =
    closeError instanceof AggregateError
      ? closeError.errors.map((error: Error) => error.message)
      : [];
  expect(closeMessages).toEqual(["close hook failed", "first release failed"]);
  expect(first.references).toBe(0);
  expect(firstReleased).toBe(1);
  let disposeError: unknown;
  try {
    table.dispose();
  } catch (error) {
    disposeError = error;
  }
  expect(disposeError).toBeInstanceOf(AggregateError);
  const disposeMessages =
    disposeError instanceof AggregateError
      ? disposeError.errors.map((error: Error) => error.message)
      : [];
  expect(disposeMessages).toEqual(["close hook failed"]);
  expect(second.references).toBe(0);
  expect(secondReleased).toBe(1);
});
test("renumber releases the replaced binding when the close hook throws or reenters", () => {
  const table = new DescriptorTable();
  let movedReleased = 0;
  let replacedReleased = 0;
  const moved = pipeDescription(() => {
    movedReleased++;
  });
  const replaced = pipeDescription(() => {
    replacedReleased++;
  });
  const from = table.add(moved, rights);
  const to = table.add(replaced, rights);
  table.setOnClose(() => {
    throw new Error("close hook failed");
  });
  expect(() => table.renumber(from, to)).toThrow("close hook failed");
  expect(table.get(from)).toBeUndefined();
  expect(table.get(to)!.description).toBe(moved);
  expect(replaced.references).toBe(0);
  expect(replacedReleased).toBe(1);
  expect(moved.references).toBe(1);
  table.setOnClose(undefined);
  table.dispose();
  expect(moved.references).toBe(0);
  expect(movedReleased).toBe(1);

  const reentrant = new DescriptorTable();
  const source = pipeDescription();
  const target = pipeDescription();
  const reopened = pipeDescription();
  const reFrom = reentrant.add(source, rights);
  const reTo = reentrant.add(target, rights);
  reentrant.setOnClose(() => {
    reentrant.setOnClose(undefined);
    reentrant.close(reTo);
    reentrant.addAt(reFrom, reopened, rights);
  });
  expect(reentrant.renumber(reFrom, reTo)).toBe(true);
  expect(target.references).toBe(0);
  expect(source.references).toBe(0);
  expect(reentrant.get(reTo)).toBeUndefined();
  expect(reentrant.get(reFrom)!.description).toBe(reopened);
  expect(reopened.references).toBe(1);
  reentrant.dispose();
  expect(reopened.references).toBe(0);
});
