import { afterEach, expect, test } from "bun:test"
import {
  createMockVfsExecutableRegistry,
  lookupTestVfsExecutable,
  testVfsFileRevision,
} from "./fixtures/vfs-executable-registry.js"
import { TestVfs } from "./vfs-test-fs.js"
import {
  ExecutableNotFound,
  ExecutableNotRunnable,
  ExecutableFormatError,
  Signal,
  waitStatus,
  type ProcessContext,
  type SpawnRequest,
} from "../proc"
import { ownedSupervisor } from "./support/owned-supervisor.ts"

const filesystems: TestVfs[] = []
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close()
})
function testFilesystem(): TestVfs {
  const fs = new TestVfs()
  filesystems.push(fs)
  return fs
}

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const request = (executable: string, cwd = "/"): SpawnRequest => ({
  executable,
  argv: [executable],
  env: {},
  cwd,
  job: 0,
  fds: [],
})

function reviewSymlink(fs: ReturnType<typeof fixture>["fs"], path: string, target: string): void {
  const resolved = fs.resolveAbsolute(path)
  if (typeof resolved === "number") throw new Error(`cannot resolve ${path}`)
  expect(fs.symlink(resolved, target)).toBe(0)
}

test("final symlink traversal respects the filesystem 40-link limit", async () => {
  const state = fixture()
  try {
    for (let index = 0; index < 41; index++)
      reviewSymlink(
        state.fs,
        `/bin/link-${index}`,
        index === 40 ? "test-guest" : `link-${index + 1}`,
      )
    const pid = await state.spawn(request("/bin/link-0"))
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "start-failed",
      error: "ELOOP",
      code: 40,
    })
    expect(state.loads).toBe(0)
  } finally {
    state.dispose()
  }
})

test("symlink scripts resolve relative shebang interpreters against process cwd", async () => {
  const state = fixture()
  try {
    state.fs.mkdirp("/links")
    state.fs.writeFile("/tools/script", "#!./test-guest\n", 0o755)
    reviewSymlink(state.fs, "/links/script", "/tools/script")
    expect(
      await state.registry.resolve("/tools/script", "/bin", undefined, ["/tools/script", "arg"]),
    ).toMatchObject({ adapter: "test", argv: ["./test-guest", "/tools/script", "arg"] })
    expect(
      await state.registry.resolve("/links/script", "/bin", undefined, ["/links/script", "arg"]),
    ).toMatchObject({ adapter: "test", argv: ["./test-guest", "/links/script", "arg"] })
  } finally {
    state.dispose()
  }
})

test("registered final link target can traverse a directory symlink", async () => {
  const state = fixture()
  try {
    reviewSymlink(state.fs, "/alias", "/bin")
    reviewSymlink(state.fs, "/bin/indirect", "/alias/test-guest")
    // Registering through a directory symlink to the already-bound revision conflicts cleanly.
    expect(() => state.register("/alias/test-guest", { module, adapter: "wrong-owner" })).toThrow(
      /already bound/i,
    )
    expect(await state.registry.resolve("/bin/indirect")).toMatchObject({
      module,
      adapter: "test",
    })
    state.unregister("/bin/test-guest")
    await expect(state.registry.check("/bin/indirect")).rejects.toMatchObject({ code: "ENOEXEC" })
    state.register("/bin/test-guest", { module, adapter: "replacement" })
    expect(await state.registry.resolve("/bin/indirect")).toMatchObject({ adapter: "replacement" })
  } finally {
    state.dispose()
  }
})

test("link registration cannot override target ownership and replacement is live", async () => {
  const state = fixture()
  try {
    reviewSymlink(state.fs, "/bin/link", "test-guest")
    state.register("/bin/link", { module, adapter: "wrong-owner" })
    await expect(state.registry.check("/bin/link")).resolves.toBeUndefined()
    expect(state.loads).toBe(0)
    state.unregister("/bin/test-guest")
    await expect(state.registry.check("/bin/link")).rejects.toMatchObject({ code: "ENOEXEC" })
    state.register("/bin/test-guest", { module, adapter: "replacement" })
    expect(await state.registry.resolve("/bin/link")).toMatchObject({ adapter: "replacement" })
    state.fs.remove("/bin/test-guest")
    state.fs.mkdirp("/bin/test-guest")
    await expect(state.registry.resolve("/bin/link")).rejects.toMatchObject({ code: "EACCES" })
  } finally {
    state.dispose()
  }
})

test("multi-hop relative and absolute links retain caller argv and reject target deletion", async () => {
  const state = fixture()
  try {
    state.fs.mkdirp("/links")
    reviewSymlink(state.fs, "/links/outer", "../bin/inner")
    reviewSymlink(state.fs, "/bin/inner", "/bin/test-guest")
    expect(
      await state.registry.resolve("./outer", "/links", undefined, ["caller-argv", "arg"]),
    ).toMatchObject({ module, adapter: "test", argv: ["caller-argv", "arg"] })
    expect(state.loads).toBe(1)
    state.fs.remove("/bin/test-guest")
    await expect(state.registry.resolve("./outer", "/links")).rejects.toMatchObject({
      code: "ENOENT",
    })
  } finally {
    state.dispose()
  }
})

function fixture() {
  const fs = testFilesystem()
  fs.writeFile("/bin/test-guest", new Uint8Array(), 0o755)
  let loads = 0
  const lookups: string[] = [],
    contexts: ProcessContext[] = [],
    failures: unknown[] = []
  const reg = createMockVfsExecutableRegistry({
    lookup: (path) => {
      lookups.push(path)
      return lookupTestVfsExecutable(fs, path)
    },
    read: (path) => fs.readFile(path),
    revisionForPath: (path) => testVfsFileRevision(fs, path),
  })
  const registry = reg.registry
  reg.register("/bin/test-guest", {
    adapter: "test",
    module: () => {
      loads++
      return module
    },
    interruptible: true,
  })
  const owned = ownedSupervisor({
    registry,
    startFailed(_pid, error) {
      failures.push(error)
    },
    launch(context) {
      contexts.push(context)
      context.exit(23)
      return { terminate() {} }
    },
  })
  return {
    ...owned,
    fs,
    registry,
    register: reg.register,
    unregister: reg.unregister,
    lookups,
    contexts,
    failures,
    get loads() {
      return loads
    },
  }
}

for (const [executable, cwd] of [
  ["./test-guest", "/bin"],
  ["test-guest", "/bin"],
  ["/bin/../bin/./test-guest", "/elsewhere"],
  ["/../bin/test-guest", "/"],
  ["../bin/test-guest", "/"],
  ["/bin/../../bin/test-guest", "/"],
] as const) {
  test(`spawn resolves ${executable} against cwd ${cwd}`, async () => {
    const state = fixture()
    try {
      const spec = request(executable, cwd)
      const spawned = state.spawn(spec)
      spec.cwd = "/changed-after-spawn"
      const pid = await spawned
      await state.supervisor.start(pid)
      expect(await state.supervisor.waitForExit(state.root, pid)).toEqual({
        kind: "exited",
        code: 23,
        status: 23,
      })
      expect(state.lookups).toEqual([
        executable.startsWith("/") ? executable : `${cwd}/${executable}`,
      ])
      expect(state.contexts[0]?.request.cwd).toBe(cwd)
      expect(state.contexts[0]?.interruptible).toBe(true)
      expect(state.loads).toBe(1)
    } finally {
      state.dispose()
    }
  })
}

test("spawn follows a symlink to the canonical registered executable", async () => {
  const state = fixture()
  try {
    const link = state.fs.resolveAbsolute("/bin/test-link")
    if (typeof link === "number") throw new Error("missing symlink path")
    expect(state.fs.symlink(link, "test-guest")).toBe(0)
    const pid = await state.spawn({
      ...request("./test-link", "/bin"),
      argv: ["./test-link", "argument"],
      env: { MARKER: "preserved" },
    })
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "exited",
      code: 23,
    })
    expect(state.contexts[0]).toMatchObject({
      module,
      adapter: "test",
      interruptible: true,
      request: {
        executable: "./test-link",
        argv: ["./test-link", "argument"],
        env: { MARKER: "preserved" },
        cwd: "/bin",
        // The broker reserves without bindings; admission installs them in the child's table.
        fds: [],
      },
    })
    expect(state.loads).toBe(1)
  } finally {
    state.dispose()
  }
})

test("spawn retains dangling and looping symlink errors", async () => {
  const state = fixture()
  try {
    const loopA = state.fs.resolveAbsolute("/bin/loop-a")
    const loopB = state.fs.resolveAbsolute("/bin/loop-b")
    const dangling = state.fs.resolveAbsolute("/bin/dangling")
    if (typeof loopA === "number" || typeof loopB === "number" || typeof dangling === "number")
      throw new Error("missing symlink path")
    expect(state.fs.symlink(loopA, "loop-b")).toBe(0)
    expect(state.fs.symlink(loopB, "loop-a")).toBe(0)
    expect(state.fs.symlink(dangling, "missing")).toBe(0)
    for (const [executable, error, code] of [
      ["/bin/loop-a", "ELOOP", 40],
      ["/bin/dangling", "ENOENT", 2],
    ] as const) {
      const pid = await state.spawn(request(executable))
      await state.supervisor.start(pid)
      expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
        kind: "start-failed",
        error,
        code,
      })
    }
    expect(state.loads).toBe(0)
  } finally {
    state.dispose()
  }
})

for (const [stateChange, code, error, status, failureType] of [
  ["missing", 2, "ENOENT", 127, ExecutableNotFound],
  ["deleted", 2, "ENOENT", 127, ExecutableNotFound],
  ["directory", 13, "EACCES", 126, ExecutableNotRunnable],
  ["unregistered", 8, "ENOEXEC", 126, ExecutableFormatError],
] as const) {
  test(`spawn checks the live filesystem before loading a ${stateChange} executable`, async () => {
    const state = fixture()
    try {
      let executable = "/bin/test-guest"
      if (stateChange === "missing") executable = "/bin/missing"
      if (stateChange === "deleted" || stateChange === "directory") state.fs.remove(executable)
      if (stateChange === "directory") state.fs.mkdirp(executable)
      if (stateChange === "unregistered") state.unregister(executable)
      const pid = await state.spawn(request(executable))
      await state.supervisor.start(pid)
      const result = await state.supervisor.waitForExit(state.root, pid)
      expect(result).toEqual({
        kind: "start-failed",
        code,
        error,
        status: null,
      })
      expect(waitStatus(result)).toBe(status)
      expect(state.failures[0]).toBeInstanceOf(failureType)
      expect(state.failures[0]).toMatchObject({ code: error })
      if (stateChange === "directory") expect(String(state.failures[0])).toContain("directory")
      expect(state.contexts).toEqual([])
      expect(state.loads).toBe(0)
    } finally {
      state.dispose()
    }
  })
}

test("cached modules still require a live file for every spawn", async () => {
  const state = fixture()
  try {
    const first = await state.spawn(request("/bin/test-guest"))
    await state.supervisor.start(first)
    expect(waitStatus(await state.supervisor.waitForExit(state.root, first))).toBe(23)
    state.fs.remove("/bin/test-guest")
    const second = await state.spawn(request("/bin/test-guest"))
    await state.supervisor.start(second)
    expect(waitStatus(await state.supervisor.waitForExit(state.root, second))).toBe(127)
    state.fs.mkdirp("/bin/test-guest")
    const third = await state.spawn(request("/bin/test-guest"))
    await state.supervisor.start(third)
    expect(waitStatus(await state.supervisor.waitForExit(state.root, third))).toBe(126)
    expect(state.loads).toBe(1)
    expect(state.contexts).toHaveLength(1)
  } finally {
    state.dispose()
  }
})

test("shebang execution substitutes the registered interpreter and preserves script argv", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/interpreter", new Uint8Array(), 0o755)
    state.register("/bin/interpreter", {
      adapter: "interpreter",
      module,
    })
    state.fs.writeFile("/bin/script", "#! /bin/interpreter -x y\nignored body", 0o755)
    await expect(state.registry.check("./script", "/bin")).resolves.toBeUndefined()
    const pid = await state.spawn({
      ...request("./script", "/bin"),
      argv: ["./script", "first", "second"],
    })
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toEqual({
      kind: "exited",
      code: 23,
      status: 23,
    })
    expect(state.contexts[0]).toMatchObject({
      adapter: "interpreter",
      request: {
        executable: "./script",
        cwd: "/bin",
        argv: ["/bin/interpreter", "-x y", "./script", "first", "second"],
      },
    })
  } finally {
    state.dispose()
  }
})

for (const suffix of ["   ", "\t\t", " \t \t"])
  test(`shebang optional arguments trim trailing blanks (${JSON.stringify(suffix)})`, async () => {
    const state = fixture()
    try {
      state.fs.writeFile("/usr/bin/env", new Uint8Array(), 0o755)
      state.register("/usr/bin/env", { adapter: "env-fixture", module })
      state.fs.writeFile("/bin/script", `#!/usr/bin/env node${suffix}\n`, 0o755)
      const pid = await state.spawn({
        ...request("/bin/script"),
        argv: ["/bin/script", "argument"],
      })
      await state.supervisor.start(pid)
      expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
        kind: "exited",
        code: 23,
      })
      expect(state.contexts[0]?.request.argv).toEqual([
        "/usr/bin/env",
        "node",
        "/bin/script",
        "argument",
      ])
    } finally {
      state.dispose()
    }
  })

test("shebang lines with only trailing blanks have no optional argument", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/interpreter", new Uint8Array(), 0o755)
    state.register("/bin/interpreter", { adapter: "interpreter", module })
    state.fs.writeFile("/bin/script", "#!/bin/interpreter \t \t\n", 0o755)
    const pid = await state.spawn(request("/bin/script"))
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "exited",
      code: 23,
    })
    expect(state.contexts[0]?.request.argv).toEqual(["/bin/interpreter", "/bin/script"])
  } finally {
    state.dispose()
  }
})

test("shebang execution follows a package-bin symlink while retaining its caller path", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/interpreter", new Uint8Array(), 0o755)
    state.register("/bin/interpreter", { adapter: "interpreter", module })
    state.fs.mkdirp("/project/node_modules/.bin")
    state.fs.writeFile("/project/vite.js", "#!/bin/interpreter\n", 0o755)
    const link = state.fs.resolveAbsolute("/project/node_modules/.bin/vite")
    if (typeof link === "number") throw new Error("missing symlink path")
    expect(state.fs.symlink(link, "../../vite.js")).toBe(0)
    const pid = await state.spawn({
      ...request("./node_modules/.bin/vite", "/project"),
      argv: ["./node_modules/.bin/vite", "--version"],
    })
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "exited",
      code: 23,
    })
    expect(state.contexts[0]?.request.argv).toEqual([
      "/bin/interpreter",
      "./node_modules/.bin/vite",
      "--version",
    ])
  } finally {
    state.dispose()
  }
})

test("missing shebang interpreters fail access and spawn with ENOENT", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/script", "#!/bin/missing\n", 0o755)
    await expect(state.registry.check("/bin/script")).rejects.toMatchObject({ code: "ENOENT" })
    const pid = await state.spawn(request("/bin/script"))
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "start-failed",
      error: "ENOENT",
      code: 2,
    })
  } finally {
    state.dispose()
  }
})

test("shebang recursion is bounded and cycles report ELOOP", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/a", "#!/bin/b\n", 0o755)
    state.fs.writeFile("/bin/b", "#!/bin/a\n", 0o755)
    await expect(state.registry.check("/bin/a")).rejects.toMatchObject({ code: "ELOOP" })
    const pid = await state.spawn(request("/bin/a"))
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "start-failed",
      error: "ELOOP",
      code: 40,
    })
  } finally {
    state.dispose()
  }
})

test("registered executables keep priority over file contents", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/test-guest", "#!/bin/missing\n", 0o755)
    const pid = await state.spawn(request("/bin/test-guest"))
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "exited",
      code: 23,
    })
    expect(state.contexts[0]?.request.argv).toEqual(["/bin/test-guest"])
  } finally {
    state.dispose()
  }
})

test("malformed shebangs retain ENOEXEC instead of guessing a shell", async () => {
  const state = fixture()
  try {
    state.fs.writeFile("/bin/malformed", "#!\nplain text", 0o755)
    const pid = await state.spawn(request("/bin/malformed"))
    await state.supervisor.start(pid)
    expect(await state.supervisor.waitForExit(state.root, pid)).toMatchObject({
      kind: "start-failed",
      error: "ENOEXEC",
      code: 8,
    })
  } finally {
    state.dispose()
  }
})

test("asynchronous filesystem admission retains the exact leased file revision", async () => {
  let release!: (file: {
    kind: "file"
    executable: true
    fileIdentity: string
    contentVersion: string
  }) => void
  const firstLookup = new Promise<{
    kind: "file"
    executable: true
    fileIdentity: string
    contentVersion: string
  }>((resolve) => {
    release = resolve
  })
  let calls = 0
  let currentRev = { fileIdentity: "rev:1", contentVersion: "c:1" }
  const reg = createMockVfsExecutableRegistry({
    lookup: () => {
      calls++
      if (calls === 1) return firstLookup
      return { kind: "file", executable: true, ...currentRev }
    },
    revisionForPath: () => currentRev,
  })
  reg.register("/bin/test-guest", { module, adapter: "original", interruptible: true })
  const pending = reg.registry.resolve("./test-guest", "/bin")
  currentRev = { fileIdentity: "rev:2", contentVersion: "c:2" }
  const secondToken = reg.bindings.reservePath("/bin/test-guest-v2", {
    module,
    adapter: "replacement",
    interruptible: false,
  })
  secondToken.bind(currentRev)
  release({ kind: "file", executable: true, fileIdentity: "rev:1", contentVersion: "c:1" })
  expect(await pending).toMatchObject({
    kind: "module",
    module,
    adapter: "original",
    interruptible: true,
  })
  expect(await reg.registry.resolve("/bin/test-guest")).toMatchObject({
    kind: "module",
    module,
    adapter: "replacement",
    interruptible: false,
  })
})

// process-worker-ownership.test.ts checks that this kill releases the child's installed bindings.
test("cancellation during filesystem admission never launches", async () => {
  let release!: (file: { kind: "file"; executable: true }) => void
  const lookup = new Promise<{ kind: "file"; executable: true }>((resolve) => {
    release = resolve
  })
  const reg = createMockVfsExecutableRegistry({ lookup: () => lookup })
  let loads = 0
  reg.register("/bin/test-guest", {
    module: () => {
      loads++
      return module
    },
    adapter: "test",
  })
  let launched = 0
  const { supervisor, root, spawn, dispose } = ownedSupervisor({
    registry: reg.registry,
    launch() {
      launched++
      return { terminate() {} }
    },
  })
  try {
    const pid = await spawn(request("/bin/test-guest"))
    const starting = supervisor.start(pid)
    supervisor.kill(pid, Signal.SIGKILL)
    expect(await supervisor.waitForExit(root, pid)).toEqual({
      kind: "signaled",
      code: Signal.SIGKILL,
      status: 128 + Signal.SIGKILL,
    })
    release({ kind: "file", executable: true })
    await starting
    expect(launched).toBe(0)
    expect(loads).toBe(0)
  } finally {
    release({ kind: "file", executable: true })
    dispose()
  }
})

test("executable checks share live admission rules without loading modules", async () => {
  const state = fixture()
  try {
    await expect(state.registry.check("../bin/./test-guest", "/bin")).resolves.toBeUndefined()
    expect(state.loads).toBe(0)
    expect(state.contexts).toHaveLength(0)
    for (const [path, code] of [
      ["/bin/test-guest/", "ENOTDIR"],
      ["/missing/../bin/test-guest", "ENOENT"],
      ["/bin/test-guest/../test-guest", "ENOTDIR"],
      ["/../missing/../bin/test-guest", "ENOENT"],
      ["/../bin/test-guest/../test-guest", "ENOTDIR"],
    ]) {
      await expect(state.registry.check(path!)).rejects.toMatchObject({ code })
    }
    state.unregister("/bin/test-guest")
    await expect(state.registry.check("/bin/test-guest")).rejects.toMatchObject({
      code: "ENOEXEC",
    })
    state.fs.remove("/bin/test-guest")
    await expect(state.registry.check("/bin/test-guest")).rejects.toMatchObject({ code: "ENOENT" })
    expect(state.loads).toBe(0)
  } finally {
    state.dispose()
  }
})

test("canceling a process does not cancel compilation shared with another process", async () => {
  let compile!: (module: WebAssembly.Module) => void, loaded!: () => void
  const loading = new Promise<void>((resolve) => {
    loaded = resolve
  })
  const compilation = new Promise<WebAssembly.Module>((resolve) => {
    compile = resolve
  })
  let loads = 0,
    launches = 0
  const reg = createMockVfsExecutableRegistry({
    lookup: () => ({ kind: "file", executable: true }),
  })
  const registry = reg.registry
  reg.register("/bin/test-guest", {
    adapter: "test",
    module: () => {
      loads++
      loaded()
      return compilation
    },
  })
  const { supervisor, root, spawn, dispose } = ownedSupervisor({
    registry,
    launch(context) {
      launches++
      context.exit(23)
      return { terminate() {} }
    },
  })
  try {
    // The page starts each child as soon as it admits it.
    const first = await spawn(request("/bin/test-guest"))
    const startingFirst = supervisor.start(first)
    await loading
    const second = await spawn(request("/bin/test-guest"))
    const startingSecond = supervisor.start(second)
    supervisor.kill(first, Signal.SIGKILL)
    expect(waitStatus(await supervisor.waitForExit(root, first))).toBe(128 + Signal.SIGKILL)
    compile(module)
    await Promise.all([startingFirst, startingSecond])
    expect(waitStatus(await supervisor.waitForExit(root, second))).toBe(23)
    expect(loads).toBe(1)
    expect(launches).toBe(1)
  } finally {
    compile(module)
    dispose()
  }
})

test("absolute executable checks clamp parent-of-root without weakening WASI capability paths", async () => {
  const state = fixture()
  try {
    expect(state.fs.resolve(state.fs.preopen("/"), "../bin/test-guest")).toBe(63)
    for (const path of ["/../bin/test-guest", "/bin/../../bin/test-guest"]) {
      await expect(state.registry.check(path)).resolves.toBeUndefined()
    }
    await expect(state.registry.check("../bin/test-guest", "/")).resolves.toBeUndefined()
    expect(state.loads).toBe(0)
    expect(state.contexts).toHaveLength(0)
  } finally {
    state.dispose()
  }
})
