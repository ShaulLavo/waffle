// Runs a command in a private network namespace whose loopback carries a public address. The UDP
// relay rows need it: the relay admits only globally routable peers, so their echo listens on a
// public address, and the namespace keeps every packet on this host.
import { relayServerBinary } from "../../waffle-relay/scripts/build-server.ts";

/** An address outside every special-use range, so the relay classifies it as global. */
export const PUBLIC_LOOPBACK = "11.250.0.1";

/**
 * `command` in a new user and network namespace with only a loopback interface, brought up with
 * `PUBLIC_LOOPBACK` added. Needs unprivileged user namespaces. The namespace ends with the
 * command, which keeps the caller's process group.
 */
export function inPublicLoopback(command: readonly string[]): string[] {
  const setup = `ip link set lo up && ip addr add ${PUBLIC_LOOPBACK}/32 dev lo && exec "$@"`;
  return ["unshare", "--user", "--map-root-user", "--net", "sh", "-c", setup, "sh"].concat(command);
}

/**
 * `env` for a command `inPublicLoopback` runs. The relay server is built first: the namespace has
 * no route out for a build to fetch anything.
 */
export function publicLoopbackEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    WAFFLE_PUBLIC_LOOPBACK: PUBLIC_LOOPBACK,
    WAFFLE_RELAY_SERVER_BIN: relayServerBinary(),
  };
}
