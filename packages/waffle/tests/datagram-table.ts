// A socket table on a fresh namespace, and the UDP sockets and addresses the datagram tests use.
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
  type KernelSocketAddr,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js";
import { NetNamespace } from "../browser/net/namespace.js";

export async function withTable(
  run: (table: KernelSocketTable) => void | Promise<void>,
): Promise<void> {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  try {
    await run(table);
  } finally {
    table.dispose();
    ns.dispose();
  }
}

export function udp(
  table: KernelSocketTable,
  domain: 1 | 2 = NetDomain.INET4,
): KernelSocketEndpoint {
  const created = table.createSocket(domain, NetType.DGRAM, NetProtocol.DEFAULT);
  if ("error" in created) throw new Error(`socket: ${created.error}`);
  return created;
}

export const v4 = (address: string, port: number): KernelSocketAddr => ({
  domain: 1,
  address,
  port,
});
export const v6 = (address: string, port: number): KernelSocketAddr => ({
  domain: 2,
  address,
  port,
  scopeId: 0,
});
