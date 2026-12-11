import {
  isBodylessPreviewResponse,
  isPreviewFramingHeader,
  PreviewFrame,
  type PreviewAsk,
  type PreviewMessage,
  type PreviewReply,
} from "./preview-protocol.js"
import { HttpMethod } from "./net/net-constants.js"

/** Structural bindings keep this module usable without service-worker globals. */
export interface PreviewClient {
  readonly url: string
  postMessage(message: PreviewMessage, transfer: MessagePort[]): void
}

export interface PreviewServiceWorkerOptions {
  scope: string
  clients: {
    get(id: string): Promise<PreviewClient | undefined>
    matchAll(options: {
      type: "window"
      includeUncontrolled: true
    }): Promise<readonly PreviewClient[]>
  }
  fetch(request: Request): Promise<Response>
  createChannel?(): MessageChannel
  claimTimeoutMs?: number
  /** Consumer policy, such as HTML script injection or isolation headers. */
  transformResponse?(response: Response, port: number): Response
  unavailableResponse?(port: number): Response
  serverErrorResponse?(message: string): Response
  unusableResponse?(status: number, error: unknown): Response
}

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } })

/** Generic preview routing. Consumers attach fetch/message listeners and own other scopes. */
export function createPreviewServiceWorker(options: PreviewServiceWorkerOptions) {
  const scope = new URL(options.scope)
  const prefix = scope.pathname
  const portPath = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d{1,5})(/.*)?$`)
  const fetchRequest = options.fetch
  const createChannel = options.createChannel ?? (() => new MessageChannel())
  const claimTimeout = options.claimTimeoutMs ?? 3000
  const isPreview = (client: PreviewClient) => {
    const url = new URL(client.url)
    return url.origin === scope.origin && url.pathname.startsWith(prefix)
  }

  function makeResponse(
    head: PreviewReply & { type: typeof PreviewFrame.Head },
    stream: ReadableStream<Uint8Array>,
    ask: PreviewAsk,
  ): Response {
    const headers = new Headers()
    for (const [name, value] of head.headers) {
      if (isPreviewFramingHeader(name)) continue
      try {
        headers.append(name, value)
      } catch {
        /* Skip headers rejected by the browser. */
      }
    }
    try {
      const response = new Response(
        isBodylessPreviewResponse(ask.method, head.status) ? null : stream,
        {
          status: head.status,
          statusText: head.statusText,
          headers,
        },
      )
      return options.transformResponse?.(response, ask.port) ?? response
    } catch (error) {
      return (
        options.unusableResponse?.(head.status, error) ??
        text(502, `Server sent an unusable response (status ${head.status}): ${String(error)}\n`)
      )
    }
  }

  function askWindow(client: PreviewClient, ask: PreviewAsk): Promise<Response | null> {
    return new Promise((resolve) => {
      const channel = createChannel()
      let body: ReadableStreamDefaultController<Uint8Array>
      let answered = false
      let finished = false
      const close = () => {
        finished = true
        clearTimeout(timer)
        channel.port1.close()
      }
      const answer = (response: Response | null) => {
        answered = true
        clearTimeout(timer)
        resolve(response)
      }
      const timer = setTimeout(() => {
        close()
        answer(null)
      }, claimTimeout)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller
        },
        cancel() {
          close()
        },
      })
      channel.port1.onmessage = (event: MessageEvent<PreviewReply>) => {
        if (finished) return
        const msg = event.data
        switch (msg.type) {
          case PreviewFrame.None:
            close()
            answer(null)
            return
          case PreviewFrame.Accepted:
            clearTimeout(timer)
            return
          case PreviewFrame.Head:
            answer(makeResponse(msg, stream, ask))
            return
          case PreviewFrame.Data:
            body.enqueue(msg.chunk)
            return
          case PreviewFrame.End:
            body.close()
            close()
            return
          case PreviewFrame.Error:
            close()
            if (!answered)
              answer(
                options.serverErrorResponse?.(msg.message) ??
                  text(502, `Server error: ${msg.message}\n`),
              )
            else body.error(new TypeError(msg.message))
            return
          case PreviewFrame.Ping:
          case PreviewFrame.Pong:
            // Liveness frames travel on the page channel, never on a request port.
            return
        }
      }
      try {
        client.postMessage(ask, [channel.port2])
      } catch {
        close()
        channel.port2.close()
        answer(null)
      }
    })
  }

  async function forward(request: Request, port: number, target: string): Promise<Response> {
    const ask: PreviewAsk = {
      type: "preview-request",
      port,
      method: request.method,
      target,
      headers: Array.from(request.headers.entries()),
      body:
        request.method !== HttpMethod.Get && request.method !== HttpMethod.Head
          ? await request.arrayBuffer()
          : null,
    }
    const windows = await options.clients.matchAll({ type: "window", includeUncontrolled: true })
    for (const client of windows) {
      if (isPreview(client)) continue
      const response = await askWindow(client, ask)
      if (response) return response
    }
    return (
      options.unavailableResponse?.(port) ?? text(502, `No server is listening on port ${port}.\n`)
    )
  }

  async function fromClient(request: Request, clientId: string, target: string): Promise<Response> {
    const client = await options.clients.get(clientId)
    const match = client && isPreview(client) ? portPath.exec(new URL(client.url).pathname) : null
    return match ? forward(request, Number(match[1]), target) : fetchRequest(request)
  }

  function claimsSocket(client: PreviewClient, port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const channel = createChannel()
      const answer = (claimed: boolean) => {
        clearTimeout(timer)
        channel.port1.close()
        resolve(claimed)
      }
      const timer = setTimeout(() => answer(false), claimTimeout)
      channel.port1.onmessage = (event) => answer(event.data?.type === PreviewFrame.Accepted)
      try {
        client.postMessage({ type: "preview-socket-probe", port }, [channel.port2])
      } catch {
        channel.port2.close()
        answer(false)
      }
    })
  }

  async function routeSocket(port: number, socket: MessagePort): Promise<void> {
    const windows = await options.clients.matchAll({ type: "window", includeUncontrolled: true })
    for (const client of windows) {
      if (isPreview(client) || !(await claimsSocket(client, port))) continue
      client.postMessage({ type: "preview-socket", port }, [socket])
      return
    }
    socket.postMessage({ type: PreviewFrame.Error })
    socket.close()
  }

  return {
    fetch(request: Request, clientId: string): Promise<Response> | undefined {
      const url = new URL(request.url)
      if (url.origin !== scope.origin) return
      const match = portPath.exec(url.pathname)
      if (match) return forward(request, Number(match[1]), (match[2] ?? "/") + url.search)
      if (clientId) return fromClient(request, clientId, url.pathname + url.search)
    },
    socket(port: number, clientURL: string, socket: MessagePort): Promise<void> | undefined {
      const url = new URL(clientURL)
      const match = url.origin === scope.origin ? portPath.exec(url.pathname) : null
      if (!match || Number(match[1]) !== port) return
      return routeSocket(port, socket)
    },
  }
}

/**
 * Await activation even when the registering page is outside the worker's scope.
 *
 * A worker in the registration's active slot is already activating or activated, and fetches it
 * handles wait for its activation, so it needs no wait. Only an installing or waiting worker is
 * watched. WebKit can resolve `register()` in a second page that registered at the same moment with
 * the active worker's state still reading "installing", and never sends that object another
 * `statechange`; waiting on it would hang forever. A "redundant" state is still a failure: the spec
 * queues that state update before it clears the active slot, so the two can briefly disagree.
 */
export function activated(registration: ServiceWorkerRegistration): Promise<void> {
  const worker = registration.installing ?? registration.waiting
  if (!worker) {
    const active = registration.active
    if (!active) return Promise.reject(new Error("service worker registration has no worker"))
    if (active.state === "redundant")
      return Promise.reject(new Error("service worker became redundant before activation"))
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const check = () => {
      if (worker.state !== "activated" && worker.state !== "redundant") return
      worker.removeEventListener("statechange", check)
      if (worker.state === "redundant")
        reject(new Error("service worker became redundant before activation"))
      else resolve()
    }
    worker.addEventListener("statechange", check)
    check()
  })
}
