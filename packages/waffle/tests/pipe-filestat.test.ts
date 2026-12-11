import { expect, test } from "bun:test"
import { Wasi } from "../core/wasi.js"
import { TestVfs as MemFS } from "./vfs-test-fs.js"
import { PipeController } from "../proc/pipes.js"
import { browserFdKindWithoutProcess, browserPipeFilestat } from "./pipe-filestat-browser.js"
import { pipeFilestatModule, type PipeFilestatGuest } from "./fixtures/pipe-filestat-guest.js"

test("stdio pipe bindings already allow filestat without changing their rights", () => {
  const pipe = new PipeController()
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new MemFS(),
    preopens: {},
    stdio: { 0: pipe.retain(1, "read"), 1: pipe.retain(1, "write") },
    namespaces: {
      runtime_proc: {
        pipe: () => -52,
        spawn: () => -52,
        fd_kind: (fd: number) => wasi.descriptors.kind(fd >>> 0),
        dup: (fd: number) => wasi.descriptors.dup(fd >>> 0),
      },
    },
    stdout() {},
    stderr() {},
    sleep() {},
  })
  try {
    const module = pipeFilestatModule(),
      instance = new WebAssembly.Instance(module, wasi.imports(module))
    wasi.start(instance)
    const guest = instance.exports as unknown as PipeFilestatGuest
    for (const fd of [0, 1]) {
      expect(guest.fd_filestat_get(fd, 256)).toBe(0)
      expect(new DataView(guest.memory.buffer).getUint8(272)).toBe(0)
      expect(wasi.descriptors.get(fd)!.rightsBase & (1n << 21n)).toBe(1n << 21n)
    }
  } finally {
    wasi.descriptors.dispose()
    pipe.dispose()
  }
})

test("guest pipe filestat survives transfer to a real child Worker after parent close", async () => {
  await browserPipeFilestat(new URL("./fixtures/pipe-filestat-worker.ts", import.meta.url).href)
}, 15_000)

test("signal-only worker namespace exposes fd_kind without a process transport", async () => {
  await browserFdKindWithoutProcess()
})
