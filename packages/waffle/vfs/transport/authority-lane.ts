import { Errno, VfsErrnoError } from "../errno.js";
import { AuthorityOpcode, MAX_SPAWN_FDS } from "./lane-layout.js";

/** The two requests an authority lane may make, as the kernel's spawn host serves them. */
export type AuthorityRequest =
  | {
      readonly type: "spawnFds";
      readonly parentPid: number;
      readonly childPid: number;
      readonly fds: readonly number[];
    }
  | { readonly type: "exitProcess"; readonly pid: number };

/** Serves an authority lane's request; `spawnFds` resolves to the child's fds. */
export type AuthorityServer = (request: AuthorityRequest) => Promise<unknown>;

/** The fields of a published frame an authority request reads. */
interface AuthorityFrame {
  readonly opcode: number;
  readonly arg0: bigint;
  readonly arg1: bigint;
  readonly frameLen: number;
  readonly payload: Uint8Array;
}

/**
 * Decode and serve one authority-lane frame. A clone's child fds land in `reply`; the result is
 * their count. Anything but a spawn or an exit is EBADF, and a malformed or oversized clone is
 * refused before `serve` runs.
 */
export async function serveAuthorityFrame(
  serve: AuthorityServer,
  frame: AuthorityFrame,
  reply: Int32Array,
): Promise<number> {
  switch (frame.opcode) {
    case AuthorityOpcode.EXIT_PROCESS:
      await serve({ type: "exitProcess", pid: Number(frame.arg0) });
      return 0;
    case AuthorityOpcode.SPAWN_FDS: {
      const count = frame.frameLen / 4;
      if (!Number.isInteger(count)) throw new VfsErrnoError(Errno.EINVAL, "Malformed SPAWN_FDS");
      // Checked before anything changes: the reply must fit the payload too.
      if (count > MAX_SPAWN_FDS) throw new VfsErrnoError(Errno.E2BIG, "Too many SPAWN_FDS fds");
      const { payload } = frame;
      const fds = Array.from(new Int32Array(payload.buffer, payload.byteOffset, count));
      const parentPid = Number(frame.arg0);
      const childPid = Number(frame.arg1);
      const cloned = (await serve({ type: "spawnFds", parentPid, childPid, fds })) as number[];
      reply.set(cloned);
      return count;
    }
    default:
      throw new VfsErrnoError(Errno.EBADF, "An authority lane may only spawn and exit");
  }
}
