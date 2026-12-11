import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type Server, type Socket } from "node:net"
import {
  launchWith,
  type Launcher,
  type RunningServer,
} from "../../waffle-relay/conformance/launcher.ts"
import { binaryLauncher } from "../../waffle-relay/conformance/launchers/native.ts"
import { relayServerBinary } from "../../waffle-relay/scripts/build-server.ts"
import { mintRelayToken } from "../../waffle-relay/src/token.js"
import type { LogEvent } from "../../waffle-relay/conformance/contract.ts"
import type { RelayBrowserConfig, RelayModeResult } from "./network-relay-contract.js"
import { refusedPort } from "../../waffle-relay/conformance/support/targets.ts"

// The refused target must stay refused. A port that was bound and released can be taken by any
// other listener; this one is never handed out, and loading fails if something listens on it.
const REFUSED_PORT = await refusedPort()

export interface RelayBrowserFixtureOptions {
  /** Starts the relay server; the default runs the built release binary. */
  readonly launcher?: () => Launcher
}

export function createRelayBrowserFixture(options: RelayBrowserFixtureOptions = {}) {
  const sockets = new Set<Socket>()
  const servers = new Set<Server>()
  const received = { echo: 0, ssl: 0 }
  /** Target connections that received payload bytes: every one must log its open and close. */
  const exchanges = { echo: 0, ssl: 0 }
  /** Every connection the targets accepted, with or without bytes: each ends in one log event. */
  const accepted = { echo: 0, ssl: 0 }
  let relay: RunningServer | undefined
  let starting: Promise<RelayBrowserConfig> | undefined
  let config: RelayBrowserConfig | undefined
  let closing: Promise<void> | undefined
  const own = (socket: Socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => sockets.delete(socket))
  }
  const echo = createServer({ allowHalfOpen: true }, (socket) => {
    own(socket)
    accepted.echo += 1
    let sawData = false
    echoBytes(socket, (count) => {
      if (!sawData && count > 0) {
        sawData = true
        exchanges.echo += 1
      }
      received.echo += count
    })
  })
  const ssl = createServer({ allowHalfOpen: true }, (socket) => {
    own(socket)
    accepted.ssl += 1
    let sawData = false
    let request = Buffer.alloc(0)
    socket.on("data", (chunk: Buffer) => {
      if (!sawData && chunk.length > 0) {
        sawData = true
        exchanges.ssl += 1
      }
      received.ssl += chunk.length
      request = Buffer.concat([request, chunk])
      if (request.length < 8) return
      if (!request.equals(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]))) socket.resetAndDestroy()
      else socket.end("N")
    })
    socket.on("end", () => socket.end())
  })
  servers.add(echo)
  servers.add(ssl)
  const close = () => (closing ??= teardown())
  async function teardown(): Promise<void> {
    await starting?.catch(() => {})
    const results = await Promise.allSettled([relay?.stop()])
    await Promise.all(Array.from(sockets, destroy))
    await Promise.all(Array.from(servers, stopServer))
    assert.equal(sockets.size, 0, "target sockets remain after fixture disposal")
    assert.ok(Array.from(servers).every((server) => !server.listening))
    for (const result of results) if (result.status === "rejected") throw result.reason
    console.log(
      JSON.stringify({
        cleanup: "network-relay",
        sockets: sockets.size,
        active: 0,
        listeners: 0,
        received,
      }),
    )
  }
  async function start(
    origin: string,
    webtransport: boolean,
    signal?: AbortSignal,
  ): Promise<RelayBrowserConfig> {
    signal?.throwIfAborted()
    const launcher = options.launcher?.() ?? binaryLauncher(relayServerBinary())
    const echoPort = await listen(echo)
    signal?.throwIfAborted()
    const sslPort = await listen(ssl)
    signal?.throwIfAborted()
    const targets = {
      echo: { host: "echo.waffle.test", port: 9000 },
      ssl: { host: "ssl.waffle.test", port: 5432 },
      refused: { host: "refused.waffle.test", port: 9001 },
      denied: { host: "denied.waffle.test", port: 9002 },
    }
    relay = await launchWith(
      {
        origins: [origin],
        webtransport,
        destinations: [
          { ...targets.echo, connect: { host: "127.0.0.1", port: echoPort } },
          { ...targets.ssl, connect: { host: "127.0.0.1", port: sslPort } },
          { ...targets.refused, connect: { host: "127.0.0.1", port: REFUSED_PORT } },
        ],
      },
      launcher,
    )
    signal?.throwIfAborted()
    const token = await mintRelayToken(relay.secret, {
      exp: Math.floor(Date.now() / 1000) + 600,
      sub: "n5-browser",
      dst: [targets.echo, targets.ssl, targets.refused],
    })
    signal?.throwIfAborted()
    config = { endpoint: relay.endpoint, token, targets, webtransport }
    return config
  }
  return {
    close,
    start(origin: string, webtransport: boolean, signal?: AbortSignal) {
      if (closing || starting) throw new Error("Relay fixture already started or closed")
      return (starting = start(origin, webtransport, signal))
    },
    async idle(signal?: AbortSignal): Promise<Response> {
      // The relay writes its log lines from a separate queue, so idle diagnostics do not mean its
      // open and close lines have arrived. Idle also waits until every target exchange that carried
      // bytes has both its open and close logged, every logged open has its close, and every
      // connection a target accepted, even one that carried no bytes, has its close or denial.
      await waitFor(
        async () =>
          sockets.size === 0 &&
          (await relay?.diagnostics())?.activeStreams === 0 &&
          logged(relay?.logs ?? [], { exchanges, received, accepted }),
        "relay and target disposal",
        signal,
      )
      return Response.json({ sockets: 0, active: 0 })
    },
    /** The relay's log events so far. */
    logs(): readonly LogEvent[] {
      return relay?.logs ?? []
    },
    verify(carriers: readonly RelayModeResult["carrier"][]): void {
      assert.ok(config && relay)
      const { logs } = relay
      const { targets } = config
      const opens = logs.filter((entry) => entry.event === "open")
      for (const carrier of carriers) {
        const selected = opens.filter((entry) => entry.carrier === carrier)
        assert.ok(
          selected.some((entry) => entry.destination?.host === targets.echo.host),
          `No actual ${carrier} echo admission`,
        )
        assert.ok(
          selected.some((entry) => entry.destination?.host === targets.ssl.host),
          `No actual ${carrier} SSLRequest admission`,
        )
      }
      assert.ok(
        logs.some(
          (entry) => entry.event === "close" && entry.sentBytes > 0 && entry.receivedBytes > 0,
        ),
        "No bidirectional payload accounting",
      )
      assert.ok(
        !opens.some((entry) => entry.destination?.host === targets.denied.host),
        "Denied destination was admitted",
      )
      assert.ok(received.echo > 0 && received.ssl >= 8, "Real TCP targets saw no payload")
      console.log(
        JSON.stringify({
          relay: "actual-carriers",
          opens: opens.map(({ carrier, destination }) => ({ carrier, destination })),
          received,
        }),
      )
    },
  }
}

/** What the fixture's targets saw, counted per target. */
interface TargetCounts {
  /** Connections that carried payload bytes. */
  readonly exchanges: { readonly echo: number; readonly ssl: number }
  /** Payload bytes received. */
  readonly received: { readonly echo: number; readonly ssl: number }
  /** Every accepted connection. */
  readonly accepted: { readonly echo: number; readonly ssl: number }
}

/** The one denial the relay logs after it has dialed the target: the reply deadline passed. */
const POST_DIAL_DENIAL = "target-timeout"

/**
 * Whether every logged open has its close, every target exchange that carried payload bytes has
 * both its open and a matching non-zero close logged, and every accepted target connection has a
 * terminal event: a `close` or a post-dial `denied` naming its destination. Unaccepted dials log a
 * zero-byte close (and no open), and post-dial refusals send zero bytes and log `denied` rather
 * than `close`.
 *
 * The terminal-event count is a lower bound. A target cannot see relay stream ids, so a zero-byte
 * close from a dial the target never accepted can stand in for an accepted connection's event that
 * has not arrived yet. Pre-dial denials are not counted. A test that mixes unaccepted dials with
 * zero-byte accepted connections to one host waits for its own terminal line.
 */
function logged(
  logs: readonly LogEvent[],
  { exchanges, received, accepted }: TargetCounts,
): boolean {
  const opens = new Set(logs.flatMap((entry) => (entry.event === "open" ? [String(entry.id)] : [])))
  const closes = logs.flatMap((entry) => (entry.event === "close" ? [entry] : []))
  const closed = new Set(closes.map((entry) => String(entry.id)))
  for (const id of opens) if (!closed.has(id)) return false
  for (const [host, key] of [
    ["echo.waffle.test", "echo"],
    ["ssl.waffle.test", "ssl"],
  ] as const) {
    const matched = closes.filter(
      (entry) =>
        entry.destination?.host === host && entry.receivedBytes > 0 && opens.has(String(entry.id)),
    )
    const bytes = matched.reduce((sum, entry) => sum + entry.receivedBytes, 0)
    if (matched.length < exchanges[key] || bytes < received[key]) return false
    const ended = logs.filter(
      (entry) =>
        (entry.event === "close" ||
          (entry.event === "denied" && entry.reason === POST_DIAL_DENIAL)) &&
        entry.destination?.host === host,
    )
    if (ended.length < accepted[key]) return false
  }
  return true
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return address.port
}
async function stopServer(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}
async function destroy(socket: Socket): Promise<void> {
  const closed = once(socket, "close").catch(() => {})
  socket.destroy()
  await closed
}
async function waitFor(
  ready: () => Promise<boolean>,
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const deadline = Date.now() + 15000
  while (!(await ready())) {
    signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error(`${label} timed out`)
    await Bun.sleep(10)
  }
}

function echoBytes(socket: Socket, received: (count: number) => void): void {
  let prefix: Buffer | undefined = Buffer.alloc(0)
  socket.on("data", (chunk: Buffer) => {
    received(chunk.length)
    if (!prefix) {
      socket.write(chunk)
      return
    }
    prefix = Buffer.concat([prefix, chunk])
    if (prefix.length < 6) return
    if (prefix.subarray(0, 6).toString() === "RESET\n") {
      socket.resetAndDestroy()
      return
    }
    socket.write(prefix)
    prefix = undefined
  })
  socket.on("end", () => {
    if (prefix) socket.end(prefix)
    else socket.end()
  })
}
