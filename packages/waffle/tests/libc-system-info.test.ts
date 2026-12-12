import { expect, test } from "bun:test"
import { EFAULT, ERANGE } from "../core/control/errno.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js"
import { TestVfs } from "./vfs-test-fs.js"

const profile = guestModule("runtime_fs", [
  { name: "nprocessors", parameters: ["i32"] },
  { name: "uname_release", parameters: ["i32", "i32"] },
])

test("libc reads the kernel CPU count and a terminated release without a preopen", () => {
  const fs = new TestVfs()
  const { wasi, memory } = createPathOpenHost(fs, {})
  try {
    installLibcProfile(wasi)
    const guest = new WebAssembly.Instance(profile, wasi.imports(profile))
    const count = guestFunction(guest, "nprocessors")
    const release = guestFunction(guest, "uname_release")
    const bytes = new Uint8Array(memory.buffer)
    const end = bytes.length
    const expected = new TextEncoder().encode("6.12.0\0")
    const start = end - expected.length
    bytes.fill(0xff, start)
    expect(count(end - 3)).toBe(EFAULT)
    expect(release(start, expected.length + 1)).toBe(EFAULT)
    expect(release(start, expected.length - 1)).toBe(ERANGE)
    expect(bytes.slice(start)).toEqual(new Uint8Array(expected.length).fill(0xff))
    expect(count(end - 4)).toBe(0)
    expect(new DataView(memory.buffer).getUint32(end - 4, true)).toBe(navigator.hardwareConcurrency)
    expect(release(start, expected.length)).toBe(0)
    expect(bytes.slice(start)).toEqual(expected)
  } finally {
    wasi.descriptors.dispose()
    fs.close()
  }
})
