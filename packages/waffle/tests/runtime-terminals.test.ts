import { expect, test } from "bun:test";
import {
  DescriptorTable,
  OpenDescription,
  type Descriptor,
  type Stream,
} from "../core/descriptors";
import { ProcessError } from "../proc/types";
import type { WorkerDescriptorCodec } from "../proc/worker-client";
import { createRuntimeTerminalCodec, hostPipeDestination } from "../browser/runtime-terminals";
import { deliveredTerminalOutput } from "../browser/terminal-output";
import { createNullDevice } from "../core/devices";

const text = (value: string) => new TextEncoder().encode(value);
function terminal(): Stream {
  return {
    kind: "terminal",
    read: () => 0,
    write: (chunks) => chunks.reduce((count, bytes) => count + bytes.length, 0),
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  };
}
function fixture() {
  const table = new DescriptorTable();
  for (let fd = 0; fd < 3; fd++) table.open(terminal(), (1n << 29n) - 1n, 0n);
  const output: [number, string][] = [];
  const fallback: WorkerDescriptorCodec = {
    export() {
      throw new Error("terminal unexpectedly delegated to fallback");
    },
    import() {
      throw new Error("terminal token unexpectedly delegated to fallback");
    },
    discard() {
      throw new Error("terminal token unexpectedly delegated to fallback");
    },
  };
  const codec = createRuntimeTerminalCodec({
    descriptors: table,
    fallback,
    output: deliveredTerminalOutput((fd, bytes) => {
      output.push([fd, new TextDecoder().decode(bytes)]);
      return bytes.length;
    }),
  });
  return { table, codec, output, fallback };
}
function borrowed(description: OpenDescription): Descriptor {
  return {
    description,
    resource: description.resource,
    rightsBase: (1n << 29n) - 1n,
    rightsInheriting: 0n,
  };
}

test("null devices transfer without filesystem payloads or terminal provenance", () => {
  const state = fixture();
  const table = new DescriptorTable();
  try {
    const fd = table.open(createNullDevice(1), (1n << 29n) - 1n, 0n);
    const token = state.codec.export(table.get(fd)!, 2);
    expect(token).toEqual({ kind: "null-device", fdflags: 1 });
    const description = state.codec.import(token, 3);
    const resource = description.resource;
    if (resource.kind !== "device") throw Error("not a null device");
    expect(resource.fdflags).toBe(1);
    expect(resource.read([new Uint8Array(8)])).toBe(0);
    expect(resource.write([text("discarded")])).toBe(9);
    state.codec.discard(token);
  } finally {
    table.dispose();
    state.table.dispose();
  }
});

test("default host output checks activity and stdin defaults to EOF", () => {
  const state = fixture();
  const imported = new DescriptorTable();
  let active = true;
  const codec = createRuntimeTerminalCodec({
    fallback: state.fallback,
    output: deliveredTerminalOutput((fd, bytes) => {
      state.output.push([fd, new TextDecoder().decode(bytes)]);
      return bytes.length;
    }),
    checkActive() {
      if (!active) throw Error("revoked");
    },
  });
  try {
    const stdinFd = imported.add(codec.import({ kind: "web-terminal", target: 0 }, 2), {
      rightsBase: 0n,
      rightsInheriting: 0n,
    });
    const stdinStream = imported.get(stdinFd)!.resource;
    if (stdinStream.kind !== "terminal") throw Error("not a terminal");
    expect(stdinStream.tryRead?.([new Uint8Array(1)])).toBe(0);
    expect(stdinStream.readiness().hangup).toBe(true);
    for (const target of [1, 2] as const) {
      const description = codec.import({ kind: "web-terminal", target }, 2);
      const fd = imported.add(description, { rightsBase: 0n, rightsInheriting: 0n });
      const stream = imported.get(fd)!.resource;
      if (stream.kind !== "terminal") throw Error("not a terminal");
      expect(stream.tryWrite?.([text(`fd${target}`)])).toBe(3);
      expect(codec.export(imported.get(fd)!, 3)).toEqual({ kind: "web-terminal", target });
      active = false;
      expect(() => stream.write([text("blocked")])).toThrow("revoked");
      active = true;
    }
    expect(state.output).toEqual([
      [1, "fd1"],
      [2, "fd2"],
    ]);
  } finally {
    imported.dispose();
    state.table.dispose();
  }
});

test("default runtime stdio transfers without Bun slots and routes stdout/stderr separately", () => {
  const state = fixture();
  try {
    for (const fd of [0, 1, 2]) {
      const token = state.codec.export(state.table.get(fd)!, 2);
      const resource = state.codec.import(token, 2).resource;
      expect(resource.kind).toBe("terminal");
      if (resource.kind !== "terminal") throw new Error("not terminal");
      if (fd === 0) expect(resource.read([new Uint8Array(8)])).toBe(0);
      else expect(resource.write([text(`fd${fd}`)])).toBe(3);
      state.codec.discard(token);
    }
    expect(state.output).toEqual([
      [1, "fd1"],
      [2, "fd2"],
    ]);
  } finally {
    state.table.dispose();
  }
});

function pipeFixture() {
  const table = new DescriptorTable();
  for (const fd of [0, 1, 2] as const)
    table.openAt(
      fd,
      hostPipeDestination(fd, {
        kind: "pipe",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: fd === 0, writable: fd !== 0, hangup: fd === 0 }),
      }),
      (1n << 29n) - 1n,
      0n,
    );
  const output: [number, string][] = [];
  const codec = createRuntimeTerminalCodec({
    descriptors: table,
    fallback: fixture().fallback,
    output: deliveredTerminalOutput((fd, bytes) => {
      output.push([fd, new TextDecoder().decode(bytes)]);
      return bytes.length;
    }),
  });
  return { table, codec, output };
}

test("host pipe destinations reach the host output but are pipes to every generation", () => {
  const state = pipeFixture();
  const child = new DescriptorTable();
  try {
    for (const fd of [0, 1, 2]) {
      const token = state.codec.export(state.table.get(fd)!, 2);
      expect(token).toEqual({ kind: "web-terminal", target: fd, pipe: true });
      const imported = state.codec.import(token, 2);
      expect(imported.resource.kind).toBe("pipe");
      child.inherit(fd, borrowed(imported));
      // runtime_proc fd_kind: 1 is a pipe, 2 a terminal.
      expect(child.kind(fd)).toBe(1);
      const resource = imported.resource as Stream;
      if (fd === 0) expect(resource.read([new Uint8Array(8)])).toBe(0);
      else expect(resource.write([text(`fd${fd}`)])).toBe(3);
      // Re-exported by the child (for a grandchild or after 2>&1), it stays a pipe.
      expect(state.codec.export(child.get(fd)!, 3)).toEqual(token);
    }
    child.inherit(2, child.get(1)!);
    expect(state.codec.export(child.get(2)!, 3)).toEqual({
      kind: "web-terminal",
      target: 1,
      pipe: true,
    });
    expect(state.output).toEqual([
      [1, "fd1"],
      [2, "fd2"],
    ]);
  } finally {
    child.dispose();
    state.table.dispose();
  }
});

test("host pipe destinations require a pipe stream and a well-formed token", () => {
  const state = pipeFixture();
  try {
    expect(() => hostPipeDestination(1, terminal())).toThrow(TypeError);
    expect(() => state.codec.import({ kind: "web-terminal", target: 1, pipe: false }, 2)).toThrow(
      TypeError,
    );
  } finally {
    state.table.dispose();
  }
});

test("terminal dup and 2>&1 inherit the original output target rather than the child binding number", () => {
  const state = fixture();
  try {
    const alias = state.table.dup(1);
    state.table.inherit(2, state.table.get(1)!);
    for (const fd of [alias, 2]) {
      const resource = state.codec.import(state.codec.export(state.table.get(fd)!, 2), 2)
        .resource as Stream;
      expect(resource.write([text("out")])).toBe(3);
    }
    expect(state.output).toEqual([
      [1, "out"],
      [1, "out"],
    ]);
  } finally {
    state.table.dispose();
  }
});

test("terminal tokens keep their original target when re-exported through another guest's fd2", () => {
  const state = fixture();
  const child = new DescriptorTable();
  try {
    const imported = state.codec.import(state.codec.export(state.table.get(1)!, 2), 2);
    child.inherit(2, borrowed(imported));
    const secondOutput: [number, string][] = [];
    const second = createRuntimeTerminalCodec({
      descriptors: child,
      fallback: state.fallback,
      output: deliveredTerminalOutput((fd, bytes) => {
        secondOutput.push([fd, new TextDecoder().decode(bytes)]);
        return bytes.length;
      }),
    });
    const resource = second.import(second.export(child.get(2)!, 3), 3).resource as Stream;
    expect(resource.write([text("grandchild")])).toBe(10);
    expect(secondOutput).toEqual([[1, "grandchild"]]);
  } finally {
    child.dispose();
    state.table.dispose();
  }
});

test("unknown terminal resources fail with a guest ProcessError instead of a host TypeError", () => {
  const state = fixture();
  try {
    const unknown = state.table.open(terminal(), (1n << 29n) - 1n, 0n);
    expect(() => state.codec.export(state.table.get(unknown)!, 2)).toThrow(ProcessError);
  } finally {
    state.table.dispose();
  }
});

test("nonterminal descriptor tokens delegate export/import/discard to the composed codec", () => {
  const description = new OpenDescription({ kind: "directory", handle: 7 });
  const token = { kind: "fixture-token" };
  const calls: string[] = [];
  const codec = createRuntimeTerminalCodec({
    fallback: {
      export(value, pid) {
        expect(value.description).toBe(description);
        expect(pid).toBe(2);
        calls.push("export");
        return token;
      },
      import(value, pid) {
        expect(value).toBe(token);
        expect(pid).toBe(2);
        calls.push("import");
        return description;
      },
      discard(value) {
        expect(value).toBe(token);
        calls.push("discard");
      },
    },
  });
  expect(codec.export(borrowed(description), 2)).toBe(token);
  expect(codec.import(token, 2)).toBe(description);
  codec.discard(token);
  expect(calls).toEqual(["export", "import", "discard"]);
});
