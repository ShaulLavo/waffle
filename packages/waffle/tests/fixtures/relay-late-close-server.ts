// A relay stand-in for network-relay-fixture.test.ts. It exercises log-order races against the
// fixture's idle check, then reports ready with diagnostics that show no active stream:
// - `close`: one 6-byte echo exchange, open logged immediately, close delayed.
// - `both`: one 6-byte echo exchange, both open and close delayed.
// - `unaccepted-dial`: an earlier zero-byte close for the same echo host (no open) logged right
//   away, while the real 6-byte echo exchange's open and close are both delayed.
// - `post-dial-denied`: target accepts a 0-byte connection that the relay denies after dialing,
//   logging `denied` (delayed) and never logging `close`.
import { readFileSync } from "node:fs"
import { connect } from "node:net"

const LINE_DELAY_MS = 500
const [configFile, mode = "close"] = process.argv.slice(2)
const config = JSON.parse(readFileSync(configFile!, "utf8")) as {
  tcp: {
    destinations: {
      host: string
      port: number
      connect: { host: string; port: number }
    }[]
  }
}
const echo = config.tcp.destinations.find((entry) => entry.host === "echo.waffle.test")!
const destination = { host: echo.host, port: echo.port }

// Complete the target interaction before the relay reports ready.
await new Promise<void>((resolve, reject) => {
  const socket = connect(echo.connect.port, echo.connect.host, () => {
    if (mode === "post-dial-denied") socket.end()
    else socket.end("hello\n")
  })
  socket.on("data", () => {})
  socket.once("error", reject)
  socket.once("close", () => resolve())
})

const notFound = () => new Response("", { status: 404 })
const listen = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: notFound })
const diagnostics = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.json({ activeStreams: 0 }),
})
const line = (value: object) => process.stdout.write(JSON.stringify(value) + "\n")
line({
  event: "ready",
  listen: { host: "127.0.0.1", port: listen.port },
  diagnostics: { host: "127.0.0.1", port: diagnostics.port },
})
if (mode === "post-dial-denied") {
  setTimeout(
    () => line({ event: "denied", carrier: "websocket", reason: "target-timeout", destination }),
    LINE_DELAY_MS,
  )
} else {
  if (mode === "unaccepted-dial") {
    line({
      event: "close",
      id: 0,
      carrier: "websocket",
      destination,
      reason: "carrier-loss",
      sentBytes: 0,
      receivedBytes: 0,
    })
  }
  const open = { event: "open", id: 1, carrier: "websocket", destination }
  const close = {
    event: "close",
    id: 1,
    carrier: "websocket",
    destination,
    reason: "fin",
    sentBytes: 6,
    receivedBytes: 6,
  }
  if (mode === "close") line(open)
  setTimeout(() => {
    if (mode !== "close") line(open)
    line(close)
  }, LINE_DELAY_MS)
}
process.once("SIGTERM", () => {
  void Promise.all([listen.stop(true), diagnostics.stop(true)]).then(() => process.exit(0))
})
