// The server contract the conformance suite drives. The release binary implements these shapes.

export type Carrier = "websocket" | "webtransport"

export interface Destination {
  readonly host: string
  readonly port: number
  readonly connect?: { readonly host: string; readonly port: number }
  readonly allowMail?: boolean
  /** The entry also grants UDP. */
  readonly udp?: boolean
}

export interface Limits {
  readonly maxConnections?: number
  readonly maxConnectionsPerSubject?: number
  readonly attemptsPerMinute?: number
  readonly maxSubjects?: number
  readonly maxOpenBytes?: number
  readonly headerTimeoutMs?: number
  readonly connectTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly windowBytes?: number
  readonly udpDatagramsPerSecond?: number
  readonly udpBytesPerSecond?: number
}

/** `serve --config` JSON. `listen.port` and `webtransport.bind.port` may be 0. */
export interface ServerConfig {
  readonly listen: { readonly host: string; readonly port: number }
  readonly allowedOrigins: readonly string[]
  readonly tcp: {
    readonly tokenSecretFile: string
    readonly destinations: readonly Destination[]
    readonly limits?: Limits
    readonly issuer?: {
      readonly credentialFile: string
      readonly ttlSeconds: number
      readonly destinations: readonly { host: string; port: number }[]
      readonly udp?: readonly { host: string; port: number }[]
    }
    readonly resolver?: { readonly nameservers: readonly { host: string; port: number }[] }
    readonly webtransport?: {
      readonly bind: { readonly host: string; readonly port: number }
      readonly rotationMs?: number
      readonly sessionIdleTimeoutMs?: number
    }
  }
  /** Loopback-only diagnostics listener. The suite always enables it. */
  readonly diagnostics?: { readonly host: string; readonly port: number }
  /** `public: true` opens the operator's DNS scope to every public name. */
  readonly dns?: { readonly public?: boolean }
}

/**
 * The one machine-readable line a server prints on stdout once every listener is bound. It
 * carries the bound ports, so concurrent fixtures never guess free ports.
 */
export interface ReadyLine {
  readonly event: "ready"
  readonly listen: { readonly host: string; readonly port: number }
  readonly diagnostics: { readonly host: string; readonly port: number }
  readonly webtransport?: { readonly host: string; readonly port: number }
}

/** One relayed flow, as `GET /diagnostics` reports it. Each field names the rows that read it. */
export interface FlowDiagnostics {
  /** Upload bytes admitted and not yet written to the target (group 6, A2). */
  readonly toTargetBytes: number
  /** Download bytes handed to the carrier and not yet credited by the client (group 6, A4). */
  readonly toClientBytes: number
  /** Target bytes read and not yet handed to the carrier (group 6, A4). */
  readonly serverBufferedBytes: number
  /** Cumulative target bytes read (group 6). */
  readonly targetReadBytes: number
  /** Cumulative download payload handed to the carrier (group 6). */
  readonly payloadHandedToCarrier: number
  /** Cumulative upload credit handed to the carrier (group 6). */
  readonly creditHandedToCarrier: number
  /** Cumulative download credit received from the client and applied (group 6). */
  readonly creditApplied: number
}

/** `GET /diagnostics` on the diagnostics listener. */
export interface Diagnostics {
  readonly ready: boolean
  /** Admitted carrier streams, from upgrade or stream acceptance to cleanup (A3, group 1). */
  readonly activeStreams: number
  /** WebTransport sessions (A3, group 4). */
  readonly activeSessions: number
  /** Leases from the global pre-auth budget (A2, group 4). */
  readonly activeLeases: number
  readonly flows: readonly FlowDiagnostics[]
  /** UDP associations and their datagram counters, cumulative except `associations` (UDP rows). */
  readonly udp: UdpDiagnostics
}

export interface UdpDiagnostics {
  readonly associations: number
  readonly sent: number
  readonly denied: number
  readonly rateLimited: number
  readonly leaseOverflow: number
}

/** Log events the rows read. Servers may add fields; rows read only these. */
export type LogEvent =
  | { readonly event: "session-idle" }
  | {
      readonly event: "open"
      readonly id: number | string
      readonly carrier: Carrier
      readonly destination?: { readonly host: string; readonly port: number }
    }
  | {
      readonly event: "close"
      readonly id: number | string
      readonly carrier: Carrier
      /** Present once the stream's token was admitted. */
      readonly destination?: { readonly host: string; readonly port: number }
      readonly reason: string
      readonly sentBytes: number
      readonly receivedBytes: number
      readonly resetCode?: number
    }
  | {
      readonly event: "denied"
      readonly carrier: Carrier
      /** Present when the refusal came after the token named a destination, as a post-dial one does. */
      readonly destination?: { readonly host: string; readonly port: number }
      readonly reason: string
    }

/** Close codes. WebSocket uses 1000 and 4001..4004; WebTransport application codes 1..4. */
export const closeCodes = {
  graceful: { websocket: 1000, webtransport: 0 },
  targetReset: { websocket: 4001, webtransport: 1 },
  idle: { websocket: 4002, webtransport: 2 },
  limit: { websocket: 4003, webtransport: 3 },
  shutdown: { websocket: 4004, webtransport: 4 },
  protocol: { websocket: 1008, webtransport: 3 },
} as const
