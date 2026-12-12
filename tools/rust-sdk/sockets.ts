import { expect } from "bun:test"
import { Signal } from "../../packages/waffle/proc/types.ts"
import type { Runtime } from "../../packages/waffle/runtime.ts"
import { RrType } from "../../packages/waffle/tests/dns-lab.ts"
import { DnsWorld, pageDnsTransport } from "../../packages/waffle/tests/dns-world.ts"
import { registerEgressProgram } from "../../packages/waffle/tests/egress-page-programs.ts"
import { runOk } from "../../packages/waffle/tests/libc-egress-runtime.ts"
import { withCommand } from "./command.ts"

const command = "/bin/sockets"
const resolver = "/bin/resolve"
const answer = "a.test"
const held = "slow.test"
const adapter = "rust-dns"

async function cancelLookup(runtime: Runtime, world: DnsWorld) {
  const running = runtime.spawn(resolver, [held], { deadlineMs: 60_000 })
  const pending = await world.until(
    () => world.callsFor(held).some((call) => !call.aborted),
    30_000,
  )
  const killed = await running.kill()
  expect(pending).toBe(true)
  expect(killed.stopRequested).toBe("kill")
  expect(killed.exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  const cancelled = await world.until(
    () => world.callsFor(held).every((call) => call.aborted),
    30_000,
  )
  expect(cancelled).toBe(true)
}

async function testDns(runtime: Runtime, bytes: Uint8Array<ArrayBuffer>, world: DnsWorld) {
  const networkEgress = world.egress(adapter, "192.0.2.1")
  const worker = new URL("../../packages/waffle/browser/preview1-worker.ts", import.meta.url)
  await registerEgressProgram(runtime, resolver, bytes, networkEgress, worker.href)

  await cancelLookup(runtime, world)
  expect(await runOk(runtime, resolver, [answer])).toBe("[2001:db8::10]:80\n192.0.2.10:80\n")
  const granted = world.callsFor(answer)
  expect(new Set(granted.map((call) => call.type))).toEqual(new Set([RrType.A, RrType.AAAA]))
  expect(await runOk(runtime, command, [answer])).toBe(
    "failed to lookup address information: Try again\n",
  )
  expect(world.callsFor(answer)).toEqual(granted)
}

export async function testSockets(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const world = new DnsWorld(pageDnsTransport())
  try {
    await withCommand(command, bytes, async (runtime) => {
      expect(await runOk(runtime, command, [])).toBe("sockets ok\n")
      await testDns(runtime, bytes, world)
    })
  } finally {
    world.dispose()
  }
}
