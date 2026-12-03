// The server and runtime an environment selects. One calculation for the launcher, the result
// records, the bench report and the paired gate, so a report can never claim another role than the
// one that ran.
export type ServerKind = "typescript" | "native";

export interface ServerRole {
  readonly server: ServerKind;
  /** `node` or `bun` for the TypeScript server, `native` for the native one. */
  readonly runtime: string;
}

export function serverRole(env: Record<string, string | undefined> = process.env): ServerRole {
  const server = env.WAFFLE_RELAY_CONFORMANCE_SERVER ?? "typescript";
  if (server !== "typescript" && server !== "native")
    throw new TypeError("WAFFLE_RELAY_CONFORMANCE_SERVER is typescript or native");
  // WAFFLE_RELAY_TS_RUNTIME selects the TypeScript server's runtime and means nothing to native.
  if (server === "native") return { server, runtime: "native" };
  const runtime = env.WAFFLE_RELAY_TS_RUNTIME ?? "node";
  if (runtime !== "node" && runtime !== "bun")
    throw new TypeError("WAFFLE_RELAY_TS_RUNTIME is node or bun");
  return { server, runtime };
}
