import { describeResource } from "../../core/descriptors.js";
import { RIGHTS_ALL } from "../../core/rights.js";
import { runTtyOpenPeer, runTtyOpenpt, type TtyAbiHost } from "../../proc/abi/tty.js";
import type { OwnerTtyTransport, TtyEndpoint } from "../../proc/tty/endpoint.js";
import { TtyIoctl, TtyOpenFlag } from "../../proc/tty/table.js";
import type { KernelLane } from "./kernel-lane.js";
import { ioctlLane } from "./relay-lane-ops.js";

// Terminal opens on a lane through its image's owner transport, as the guest ABI makes them. They
// start no Worker, so a lane on any thread can use them.

/** Where a lane's terminal opens write the new descriptor, past the relay lanes' scratch. */
const OPEN_OUT = 2304;

/** A pty a lane opened: both descriptors in that lane's table, and the pair's table slot. */
export interface LanePty {
  readonly master: number;
  readonly slave: number;
  readonly slot: number;
  readonly masterId: number;
  readonly slaveId: number;
}

/** Open a pty through `tty` and install both ends in `lane`'s table, as the guest ABI does. */
export function ttyHost(lane: KernelLane, tty: OwnerTtyTransport, pid: number): TtyAbiHost {
  return {
    pid,
    descriptors: lane.wasi.descriptors,
    openpt: (flags) => tty.openpt(flags),
    openPeer: (master, flags) => tty.openPeer(master.endpointId, flags),
    span: (ptr, length) => new Uint8Array(lane.memory.buffer, ptr, length),
    view: (ptr, length) => new DataView(lane.memory.buffer, ptr, length),
  };
}

/** The descriptor a terminal open on `host` returned in `OPEN_OUT`. */
function opened(host: TtyAbiHost, errno: number): number {
  if (errno !== 0) throw new Error(`the terminal open failed with ${errno}`);
  return host.view(OPEN_OUT, 4).getUint32(0, true);
}

/** Open the slave of the pty whose master is `master`: another description of the same endpoint. */
export function openLaneSlave(host: TtyAbiHost, master: number): number {
  return opened(host, runTtyOpenPeer(host, master, TtyOpenFlag.NOCTTY, OPEN_OUT));
}

/** Open a pty on `lane` whose slave the process takes as its controlling terminal, then `/dev/tty`. */
export function openLaneCtty(lane: KernelLane, tty: OwnerTtyTransport, pid: number): number {
  const host = ttyHost(lane, tty, pid);
  const master = opened(host, runTtyOpenpt(host, TtyOpenFlag.NOCTTY, OPEN_OUT));
  const unlock = ioctlLane(lane, host.descriptors, master, TtyIoctl.TIOCSPTLCK, new Uint8Array(4));
  if (unlock.result !== 0) throw new Error(`the unlock failed with ${unlock.result}`);
  opened(host, runTtyOpenPeer(host, master, 0, OPEN_OUT));
  return lane.wasi.descriptors.add(describeResource(tty.openCtty(0)), {
    // The kernel narrows the grant to what a terminal slot allows.
    rightsBase: RIGHTS_ALL,
    rightsInheriting: 0n,
  });
}

export function openLanePty(lane: KernelLane, tty: OwnerTtyTransport, pid: number): LanePty {
  const host = ttyHost(lane, tty, pid);
  const master = opened(host, runTtyOpenpt(host, TtyOpenFlag.NOCTTY, OPEN_OUT));
  const unlock = ioctlLane(lane, host.descriptors, master, TtyIoctl.TIOCSPTLCK, new Uint8Array(4));
  if (unlock.result !== 0) throw new Error(`the unlock failed with ${unlock.result}`);
  const slave = openLaneSlave(host, master);
  const endpoint = (fd: number) => lane.wasi.descriptors.get(fd)!.resource as TtyEndpoint;
  return {
    master,
    slave,
    slot: endpoint(master).slot,
    masterId: endpoint(master).endpointId,
    slaveId: endpoint(slave).endpointId,
  };
}
