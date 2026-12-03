import { spyOn } from "bun:test";
import { Socket } from "node:dgram";

/** Collects the UDP sockets bound from now on that are still open, until `restore`. */
export function trackUdpSockets() {
  const open = new Set<Socket>();
  const bind = Socket.prototype.bind;
  const binds = spyOn(Socket.prototype, "bind").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    open.add(this);
    this.once("close", () => open.delete(this));
    return Reflect.apply(bind, this, args);
  });
  return { open, restore: () => binds.mockRestore() };
}
