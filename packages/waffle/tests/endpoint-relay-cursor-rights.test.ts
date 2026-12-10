import { expect, test } from "bun:test";
import { EINVAL, ENOTCAPABLE } from "../core/control/errno.js";
import type { Readiness } from "../core/descriptors.js";
import {
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js";
import {
  RelayIo,
  RelayLaneOp,
  tellLane,
  type OffsetResult,
  type RelayIoResult,
  type RelayIoName,
  type RelaySlotRef,
} from "./fixtures/relay-lane-ops.js";
import type { KernelLane } from "./fixtures/kernel-lane.js";
import { openPath, TEST_CAP_MS, withRelayLanes, type RemoteLane } from "./fixtures/relay-lanes.js";

// The kernel authorizes each operation lane B relays on a synthetic file's offset against the
// grant of the slot B names, as it is now: these requests go straight through B's relay client,
// past B's own copy of the grant, which another lane may have narrowed since.

const ALL = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL | RIGHT_POLL_FD_READWRITE;
const HOSTS = "/etc/hosts";
const WHENCE_SET = 0;
const WHENCE_CUR = 1;

interface Narrowed {
  readonly fd: number;
  readonly slot: RelaySlotRef;
}

/** A synthetic file A opened with every right, then narrowed to `rights`, as B's slot names it. */
async function narrowed(a: KernelLane, b: RemoteLane, rights: bigint): Promise<Narrowed> {
  const fd = openPath(a, HOSTS, ALL);
  expect(a.call("fd_fdstat_set_rights", fd, rights, 0n)).toBe(0);
  return { fd, slot: await b.run<RelaySlotRef>(RelayLaneOp.SLOT, fd) };
}

function relayed(
  b: RemoteLane,
  { fd, slot }: Narrowed,
  io: RelayIoName,
  extra: { readonly offset?: bigint; readonly whence?: number } = {},
): Promise<RelayIoResult> {
  return b.run<RelayIoResult>(RelayLaneOp.RELAY, fd, { io, slot, ...extra });
}

test(
  "a relayed seek needs the right to seek, and leaves the offset where it was without it",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      const file = await narrowed(a, b, RIGHT_FD_READ | RIGHT_FD_TELL | RIGHT_POLL_FD_READWRITE);
      const seek = await relayed(b, file, RelayIo.SEEK, { offset: 3n, whence: WHENCE_SET });
      expect(seek).toEqual({ result: -ENOTCAPABLE });
      expect(tellLane(a, file.fd)).toEqual({ errno: 0, offset: 0n });
      expect(await relayed(b, file, RelayIo.TELL)).toEqual({ result: 0, offset: 0n });
    });
  },
  TEST_CAP_MS,
);

test(
  "a relayed tell needs the right to tell or to seek",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      const seekOnly = await narrowed(a, b, RIGHT_FD_READ | RIGHT_FD_SEEK);
      expect(await relayed(b, seekOnly, RelayIo.TELL)).toEqual({ result: 0, offset: 0n });
      const neither = await narrowed(a, b, RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE);
      expect(await relayed(b, neither, RelayIo.TELL)).toEqual({ result: -ENOTCAPABLE });
    });
  },
  TEST_CAP_MS,
);

test(
  "B polls a synthetic file with the right to poll alone, and not without it",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      const pollOnly = await narrowed(a, b, RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE);
      expect(await relayed(b, pollOnly, RelayIo.POLL)).toEqual({ error: 0 });
      const readiness = await b.run<Readiness>(RelayLaneOp.READINESS, pollOnly.fd);
      expect(readiness.readable).toBe(true);
      expect(readiness.error).toBeUndefined();
      expect(readiness.nbytes).toBeGreaterThan(0);
      const noPoll = await narrowed(a, b, RIGHT_FD_READ | RIGHT_FD_TELL | RIGHT_FD_SEEK);
      expect(await relayed(b, noPoll, RelayIo.POLL)).toEqual({ error: ENOTCAPABLE });
    });
  },
  TEST_CAP_MS,
);

test(
  "B's seek by 0 from the offset reads it with the right to tell alone, as A's does",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      const { fd } = await narrowed(a, b, RIGHT_FD_READ | RIGHT_FD_TELL);
      const own = await b.run<OffsetResult>(RelayLaneOp.SEEK, fd, {
        offset: 0n,
        whence: WHENCE_CUR,
      });
      expect(own).toEqual({ errno: 0, offset: 0n });
    });
  },
  TEST_CAP_MS,
);

test(
  "a whence too large for the request is refused, not truncated to a valid one",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      const file = await narrowed(a, b, ALL);
      // 257 would reach the kernel as 1, a seek from the offset.
      const seek = await relayed(b, file, RelayIo.SEEK, { offset: 4n, whence: 257 });
      expect(seek).toEqual({ result: -EINVAL });
      expect(tellLane(a, file.fd)).toEqual({ errno: 0, offset: 0n });
    });
  },
  TEST_CAP_MS,
);
