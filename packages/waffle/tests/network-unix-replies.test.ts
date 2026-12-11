import { afterEach, expect, test } from "bun:test"
import { createRuntimeNetwork } from "../browser/net/runtime.js"
import { createRing } from "../browser/net/ring.js"
import { ERROR } from "../browser/net/protocol.js"
import type { AttachedSocketScope } from "../browser/net/unix-paths.js"
import type { VfsIdentity } from "../vfs/runtime-bridge.js"
import { disposeLive, Guest, live } from "./network-unix-support.js"

// The filesystem Worker's socket replies cross a message boundary. A reply that is neither a
// well-formed result nor a real errno fails the call; it never reads as success.

const identity = {} as VfsIdentity
afterEach(disposeLive)

const noFetch = async () => {
  throw Error("External fetch forbidden")
}

/** A socket scope whose every call answers `reply`. */
async function replying(reply: unknown) {
  const scope: AttachedSocketScope = {
    root: 0,
    rootIno: 1,
    client: { asyncCall: async () => reply, dispose() {} },
  }
  const owner = await createRuntimeNetwork(
    () => {},
    async () => scope,
  )
  live.push({ dispose: () => void owner.dispose() })
  const ring = createRing()
  const helper = owner.network.createHelper({
    ring,
    fetch: noFetch,
    pathScope: { filesystem: identity, directory: 1 },
  })
  live.push({ dispose: () => helper.dispose() })
  return new Guest(helper, ring)
}

const MALFORMED = [
  { error: 0 },
  { error: Number.NaN },
  { error: -1 },
  { error: 2.5 },
  { error: "EACCES", ino: 1 },
  { ino: Number.NaN },
  { ino: 1.5 },
]

for (const reply of MALFORMED) {
  test(`connect fails on the malformed reply ${JSON.stringify(reply)}`, async () => {
    const guest = await replying(reply)
    expect(await guest.call("connectPath", "/s")).toBe(ERROR)
  })

  test(`listen fails on the malformed reply ${JSON.stringify(reply)}`, async () => {
    const guest = await replying(reply)
    expect(await guest.call("listenPath", "/s")).toBe(ERROR)
  })
}

test("a real errno reply still fails with that errno", async () => {
  const guest = await replying({ error: 44 })
  expect(await guest.call("connectPath", "/s")).toBe(ERROR)
  expect(await guest.error()).toMatchObject({ code: "ENOENT", syscall: "connect" })
})
