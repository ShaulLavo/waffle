import { afterEach, beforeEach, expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import type { HandledRequest } from "../vfs/worker/page-replies.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"

// The kernel routes each page request to the one owner of its type: itself before it is active,
// the spec surface, socket reservations, socket scopes, or the host. A type no owner knows is
// refused, never dropped.

let host: VfsKernelWorkerHost
let nextId = 1

/** A request without its `id`, member by member. */
type RequestBody<R = KernelWorkerRequest> = R extends KernelWorkerRequest ? Omit<R, "id"> : never

async function send(req: RequestBody): Promise<HandledRequest["response"]> {
  const { response } = await host.handleRequest({ ...req, id: nextId++ } as KernelWorkerRequest)
  return response
}

beforeEach(async () => {
  host = new VfsKernelWorkerHost(() => {})
  const init = await send({
    type: KernelRequestType.INIT,
    config: { mounts: [{ at: "/", type: "tmpfs" }] },
  })
  expect(init.ok).toBe(true)
})

afterEach(async () => {
  await host.dispose()
})

test("a request type no owner knows is refused with ENOTSUP", async () => {
  const response = await send({ type: "notAKernelRequest" } as unknown as KernelWorkerRequest)
  expect(response).toMatchObject({
    ok: false,
    errno: Errno.ENOTSUP,
    message: "Unknown kernel request notAKernelRequest",
  })
})

test("each owner answers its own requests", async () => {
  // Preflight.
  expect(await send({ type: KernelRequestType.MOUNT_LIST })).toMatchObject({ ok: true })
  // Spec surface: releasing a handle the page never held is a no-op.
  expect(await send({ type: KernelRequestType.OBJECT_RELEASE, handle: 404 })).toMatchObject({
    ok: true,
  })
  // Socket reservations.
  expect(await send({ type: KernelRequestType.UNREGISTER_PIN_TABLE, tableId: 7 })).toMatchObject({
    ok: true,
  })
  // Socket scopes.
  const opened = await send({ type: KernelRequestType.OPEN_DIR_HANDLE, path: "/" })
  expect(opened).toMatchObject({ ok: true, result: { handle: expect.any(Number) } })
  const { handle } = (opened as { readonly result: { readonly handle: number } }).result
  expect(await send({ type: KernelRequestType.CLOSE_DIR_HANDLE, handle })).toMatchObject({
    ok: true,
  })
  // Host.
  expect(await send({ type: KernelRequestType.STAT, path: "/" })).toMatchObject({ ok: true })
})
