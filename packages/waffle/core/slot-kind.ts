import { objectFreeze } from "../proc/intrinsics/core.ts"

// Slot kinds live in core so descriptor code can name them without loading the slot table.
/** Descriptor kind encoded in `SLOT_FLAGS` bits `0..3`. */
export const SlotKind = objectFreeze({
  EMPTY: 0,
  VFS: 1,
  PIPE: 2,
  SOCKET: 3,
  TTY: 4,
  DEVICE: 5,
} as const)

export type SlotKindValue = (typeof SlotKind)[keyof typeof SlotKind]

/**
 * The resource kind of a kernel-backed endpoint a spawn or exec carries by its kernel slot, such
 * as a pipe end another lane holds the ring of: as staging reports the slot and as its token names it.
 */
export const ENDPOINT_RESOURCE = "endpoint"

/** Device kinds of `SlotKind.DEVICE` endpoint slots; the kernel refuses any other. */
export const DeviceEndpoint = objectFreeze({
  NULL: 1,
  /** A synthetic `/etc` file (core/synthetic-files.ts). */
  SYNTHETIC_FILE: 2,
  /** A stream the host serves (stdio callbacks, launch sockets, page outputs). */
  HOST_STREAM: 3,
} as const)

export type DeviceEndpointValue = (typeof DeviceEndpoint)[keyof typeof DeviceEndpoint]

/**
 * A device slot's endpoint id names its device kind in the low byte and the device's unit above
 * it: which synthetic file, or which host stream. Unit `0` names the kind itself.
 */
const DEVICE_UNIT_SHIFT = 8
const DEVICE_KIND_MASK = (1 << DEVICE_UNIT_SHIFT) - 1

/** The endpoint id of `unit` of device `kind`. */
export function deviceEndpointId(kind: number, unit = 0): number {
  return kind | (unit << DEVICE_UNIT_SHIFT)
}

/** The device kind a device slot's endpoint id names. */
export function deviceKindOf(endpointId: number): number {
  return endpointId & DEVICE_KIND_MASK
}

/** The unit a device slot's endpoint id names. */
export function deviceUnitOf(endpointId: number): number {
  return endpointId >>> DEVICE_UNIT_SHIFT
}

/**
 * Units of `DeviceEndpoint.HOST_STREAM`. A runtime terminal is the page's stdio for a root, which
 * every image of a process reaches through its own terminal output buffer; an opaque stream (an
 * embedder's `WorkerExecutor.stdio`, a direct `Wasi` host's callback terminal) only the realm
 * that made it can serve.
 */
export const HostStreamUnit = objectFreeze({
  OPAQUE: 0,
  TERMINAL_STDIN: 1,
  TERMINAL_STDOUT: 2,
  TERMINAL_STDERR: 3,
  /** The same destinations presented to the guest as pipes, as captured output is on Unix. */
  PIPE_STDIN: 4,
  PIPE_STDOUT: 5,
  PIPE_STDERR: 6,
} as const)
export type HostStreamUnit = (typeof HostStreamUnit)[keyof typeof HostStreamUnit]

/** How many runtime terminal targets there are: stdin, stdout and stderr. */
const RUNTIME_TERMINAL_TARGETS = 3

/** The host stream unit of runtime terminal `target`, presented as a pipe when `pipe`. */
export function runtimeTerminalUnit(target: 0 | 1 | 2, pipe: boolean): HostStreamUnit {
  const base = pipe ? HostStreamUnit.PIPE_STDIN : HostStreamUnit.TERMINAL_STDIN
  return (base + target) as HostStreamUnit
}

/** The runtime terminal a host stream unit names, or `undefined` for an opaque stream. */
export function runtimeTerminalOf(
  unit: number,
): { readonly target: 0 | 1 | 2; readonly pipe: boolean } | undefined {
  if (unit < HostStreamUnit.TERMINAL_STDIN || unit > HostStreamUnit.PIPE_STDERR) return undefined
  const index = unit - HostStreamUnit.TERMINAL_STDIN
  return {
    target: (index % RUNTIME_TERMINAL_TARGETS) as 0 | 1 | 2,
    pipe: index >= RUNTIME_TERMINAL_TARGETS,
  }
}

/** The end of a pipe an endpoint holds; the write end is the pipe's secondary endpoint. */
export const PipeDirection = objectFreeze({ READ: "read", WRITE: "write" } as const)
export type PipeDirection = (typeof PipeDirection)[keyof typeof PipeDirection]
