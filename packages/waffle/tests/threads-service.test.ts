import { expect, test, setDefaultTimeout } from "bun:test";
import { claimFileOffset, shareFileResource } from "../core/open-file.ts";
import { serviceFixture } from "./threads-service-fixture.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

test("the thread service submits real file reads and advances the shared cursor once", async () => {
  const value = await serviceFixture();
  try {
    value.send({ kind: "release" });
    expect(
      await value.service.submit(value.call(), {
        kind: "read",
        fd: value.fd,
        spans: [{ address: 64, length: 3 }],
      }),
    ).toEqual({ kind: "ok", value: 3 });
    expect(new Uint8Array(value.memory.buffer, 64, 3)).toEqual(new Uint8Array([65, 65, 65]));
    expect(value.resource.offset).toBe(3);
    value.send({ kind: "release" });
    expect(await value.service.submit(value.call(), { kind: "tell", fd: value.fd })).toEqual({
      kind: "ok",
      value: 3,
    });
  } finally {
    await value.dispose();
  }
});

for (const mode of ["cold", "growth"] as const) {
  test(`${mode} filesystem preparation keeps a sibling pipe and close runnable`, async () => {
    const value = await serviceFixture(mode);
    try {
      new Uint8Array(value.memory.buffer, 64, 3).set([80, 81, 82]);
      if (mode === "growth") value.resource.offset = 65536;
      let settled = false;
      const pending = value.service
        .submit(value.call(), {
          kind: mode === "cold" ? "read" : "write",
          fd: value.fd,
          spans: [{ address: 64, length: 3 }],
        })
        .then((result) => {
          settled = true;
          return result;
        });
      await value.event("held");
      expect(settled).toBe(false);
      expect(new Int32Array(value.client.connection.sections)[0]).toBe(0);
      expect(
        await value.service.submit(value.call(2), {
          kind: "write",
          fd: value.writerFd,
          spans: [{ address: 64, length: 3 }],
        }),
      ).toEqual({ kind: "ok", value: 3 });
      const bytes = new Uint8Array(3);
      expect(value.reader.tryRead([bytes])).toBe(3);
      expect(bytes).toEqual(new Uint8Array([80, 81, 82]));
      const description = value.descriptors.get(value.fd)!.description;
      expect(await value.service.submit(value.call(3), { kind: "close", fd: value.fd })).toEqual({
        kind: "ok",
        value: 0,
      });
      expect(description.references).toBe(1);
      const replacement = value.descriptors.open(
        {
          kind: "device",
          device: "null",
          read: () => 0,
          write: () => 0,
          readiness: () => ({ readable: true, writable: true, hangup: false }),
        },
        0n,
        0n,
      );
      expect(replacement).toBe(value.fd);
      expect(await value.service.submit(value.call(3), { kind: "tell", fd: replacement })).toEqual({
        kind: "error",
        errno: 76,
      });
      value.send({ kind: "release" });
      expect(await pending).toEqual({ kind: "ok", value: 3 });
      expect(value.resource.offset).toBe(mode === "cold" ? 3 : 65539);
      expect(description.references).toBe(0);
      expect(value.descriptors.get(replacement)!.resource.kind).toBe("device");
      const root = value.client.preopen("/");
      const resolved = value.client.resolve(root, "file");
      if (typeof resolved === "number" || resolved.node === undefined)
        throw new Error("file missing");
      value.client.retain(resolved.node);
      try {
        const actual = new Uint8Array(3);
        expect(value.client.read(resolved.node, [actual], mode === "cold" ? 0 : 65536)).toBe(3);
        expect(actual).toEqual(new Uint8Array(mode === "cold" ? [65, 65, 65] : [80, 81, 82]));
      } finally {
        value.client.release(resolved.node);
      }
    } finally {
      await value.dispose();
    }
  });
}

test("same-description calls queue in order and positioned writes do not change the cursor", async () => {
  const value = await serviceFixture("growth");
  try {
    new Uint8Array(value.memory.buffer, 64, 4).set([80, 81, 82, 83]);
    const first = value.service.submit(value.call(), {
      kind: "write",
      fd: value.fd,
      spans: [{ address: 64, length: 2 }],
    });
    await value.event("held");
    const second = value.service.submit(value.call(2), {
      kind: "write",
      fd: value.fd,
      spans: [{ address: 66, length: 2 }],
    });
    expect(() => value.service.submit(value.call(), { kind: "tell", fd: value.fd })).toThrow(
      "pending call",
    );
    value.send({ kind: "release" });
    expect(await first).toEqual({ kind: "ok", value: 2 });
    expect(await second).toEqual({ kind: "ok", value: 2 });
    expect(value.resource.offset).toBe(4);
    expect(
      await value.service.submit(value.call(), {
        kind: "write",
        fd: value.fd,
        position: 1,
        spans: [{ address: 67, length: 1 }],
      }),
    ).toEqual({ kind: "ok", value: 1 });
    expect(value.resource.offset).toBe(4);
    const actual = new Uint8Array(4);
    expect(value.client.read(value.resource.handle, [actual], 0)).toBe(4);
    expect(actual).toEqual(new Uint8Array([80, 83, 82, 83]));
  } finally {
    await value.dispose();
  }
});

test("append uses the filesystem EOF and returns an honest partial write", async () => {
  const value = await serviceFixture("growth");
  try {
    value.send({ kind: "release" });
    value.resource.append = true;
    new Uint8Array(value.memory.buffer, 64, 65537).fill(90);
    expect(
      await value.service.submit(value.call(), {
        kind: "write",
        fd: value.fd,
        spans: [{ address: 64, length: 65537 }],
      }),
    ).toEqual({ kind: "ok", value: 4096 });
    expect(value.resource.offset).toBe(69632);
    expect(value.client.stat(value.resource.handle).size).toBe(69632);
    expect(
      await value.service.submit(value.call(), {
        kind: "seek",
        fd: value.fd,
        offset: -1,
        whence: "end",
      }),
    ).toEqual({ kind: "ok", value: 69631 });
    expect(value.resource.offset).toBe(69631);
    expect(
      await value.service.submit(value.call(), {
        kind: "read",
        fd: value.fd,
        position: 65536,
        spans: [{ address: 0, length: 2 }],
      }),
    ).toEqual({ kind: "ok", value: 2 });
    expect(new Uint8Array(value.memory.buffer, 0, 2)).toEqual(new Uint8Array([90, 90]));
    expect(value.resource.offset).toBe(69631);
  } finally {
    await value.dispose();
  }
});

test("rejected spans, rights, and stale call keys have no file effects", async () => {
  const value = await serviceFixture("growth");
  try {
    value.send({ kind: "release" });
    const key = value.call();
    expect(
      await value.service.submit(key, {
        kind: "read",
        fd: value.fd,
        spans: [{ address: 131071, length: 2 }],
      }),
    ).toEqual({ kind: "error", errno: 21 });
    expect(() => value.service.submit(key, { kind: "tell", fd: value.fd })).toThrow("stale");
    expect(() =>
      value.service.submit(
        { thread: { directory: "other", pid: 1, tid: 1 }, sequence: 10 },
        { kind: "tell", fd: value.fd },
      ),
    ).toThrow("foreign");
    value.descriptors.get(value.fd)!.rightsBase = 0n;
    expect(
      await value.service.submit(value.call(), {
        kind: "write",
        fd: value.fd,
        spans: [{ address: 64, length: 1 }],
      }),
    ).toEqual({ kind: "error", errno: 76 });
    expect(value.resource.offset).toBe(0);
    const actual = new Uint8Array(1);
    expect(value.client.read(value.resource.handle, [actual], 0)).toBe(1);
    expect(actual).toEqual(new Uint8Array([65]));
  } finally {
    await value.dispose();
  }
});

test("an async offset lease commits once and duplicate release cannot unlock its successor", async () => {
  const value = await serviceFixture();
  try {
    const buffer = shareFileResource(value.resource, value.client.connection);
    const claim = claimFileOffset(value.resource);
    if (claim.kind !== "acquired") throw new Error("offset unavailable");
    claim.lease.commit(4);
    expect(() => claim.lease.commit(7)).toThrow("uncommitted");
    claim.lease.release();
    const next = claimFileOffset(value.resource);
    if (next.kind !== "acquired") throw new Error("successor unavailable");
    expect(next.lease.position).toBe(4);
    claim.lease.release();
    expect(Atomics.load(new Int32Array(buffer), 0)).toBe(value.client.connection.owner);
    next.lease.release();
    expect(Atomics.load(new Int32Array(buffer), 0)).toBe(0);
  } finally {
    await value.dispose();
  }
});

test("a completed file read cannot publish after actual filesystem revocation", async () => {
  const { revokeVfsIdentity } = await import("../vfs/runtime-bridge.ts");
  const value = await serviceFixture("cold");
  const completed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = value.client.readAsync.bind(value.client);
  value.client.readAsync = async (...args) => {
    const result = await read(...args);
    completed.resolve();
    await release.promise;
    return result;
  };
  try {
    new Uint8Array(value.memory.buffer)[256] = 91;
    const pending = value.service.submit(value.call(), {
      kind: "read",
      fd: value.fd,
      spans: [{ address: 256, length: 1 }],
    });
    await value.event("held");
    value.send({ kind: "release" });
    await completed.promise;
    revokeVfsIdentity(value.client.connection);
    release.resolve();
    expect(await pending).toEqual({ kind: "error", errno: 11 });
    expect(new Uint8Array(value.memory.buffer)[256]).toBe(91);
    expect(value.resource.offset).toBe(1);
  } finally {
    release.resolve();
    await value.dispose();
  }
});

for (const failureMode of ["revoke", "owner-death"] as const) {
  test(`a threaded write that committed before ${failureMode} advances and unlocks the shared offset`, async () => {
    const { revokeVfsIdentity, wakeVfsLaneLost } = await import("../vfs/runtime-bridge.ts");
    const value = await serviceFixture("growth");
    const published = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = value.client.writeAsync.bind(value.client);
    value.client.writeAsync = async (...args) => {
      const result = await write(...args);
      published.resolve();
      await release.promise;
      return result;
    };
    try {
      const shared = shareFileResource(value.resource, value.client.connection);
      new Uint8Array(value.memory.buffer).set([65, 66], 256);
      const pending = value.service.submit(value.call(), {
        kind: "write",
        fd: value.fd,
        spans: [{ address: 256, length: 2 }],
      });
      await value.event("held");
      value.send({ kind: "release" });
      await published.promise;
      if (failureMode === "revoke") revokeVfsIdentity(value.client.connection);
      else wakeVfsLaneLost(value.client.connection);
      release.resolve();
      expect(await pending).toEqual({ kind: "error", errno: 11 });
      expect(value.resource.offset).toBe(2);
      expect(Atomics.load(new Int32Array(shared), 0)).toBe(0);
    } finally {
      release.resolve();
      await value.dispose();
    }
  });
}

test("a threaded write still held by the kernel at owner death settles as an error and unlocks the cursor", async () => {
  const { wakeVfsLaneLost } = await import("../vfs/runtime-bridge.ts");
  const value = await serviceFixture("growth");
  const { connection } = value.client;
  try {
    const shared = shareFileResource(value.resource, connection);
    new Uint8Array(value.memory.buffer).set([69, 70], 256);
    const pending = value.service.submit(value.call(), {
      kind: "write",
      fd: value.fd,
      spans: [{ address: 256, length: 2 }],
    });
    await value.event("held");
    expect(Atomics.load(new Int32Array(shared), 0)).toBe(connection.owner);
    // The owner-death wake reaches the lane while the kernel still holds the write. Its outcome
    // is uncertain, so the call must not report bytes written, and siblings must not park on
    // a cursor that nothing will ever release.
    wakeVfsLaneLost(connection);
    expect(await pending).toEqual({ kind: "error", errno: 11 });
    expect(Atomics.load(new Int32Array(shared), 0)).toBe(0);
    await value.service.quiesce();
    expect(
      await value.service.submit(value.call(2), {
        kind: "write",
        fd: value.writerFd,
        spans: [{ address: 256, length: 2 }],
      }),
    ).toEqual({ kind: "error", errno: 11 });
  } finally {
    await value.dispose();
  }
});
