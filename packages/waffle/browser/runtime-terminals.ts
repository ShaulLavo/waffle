// Original browser adapter: terminal destinations are host sinks, not shared pipe rings.
import { OpenDescription, type DescriptorTable, type Stream } from "../core/descriptors.js"
import { requireBootstrapClaim, type BootstrapClaimed } from "../core/control/bootstrap-claim.ts"
import { createNullDevice, createSyntheticFile, shareSyntheticFileOffset } from "../core/devices.js"
import { isSyntheticFileName, isSyntheticFileText } from "../core/synthetic-files.js"
import { ProcessError } from "../proc/types.js"
import { TtyEndpoint } from "../proc/tty/endpoint.js"
import type { WorkerDescriptorCodec } from "../proc/worker-client.js"
import {
  HostTerminalTarget,
  markInlinePlainToken,
  type SyntheticFileToken,
} from "../proc/owner/attachment.js"
import {
  isInstance,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  WeakMapConstructor,
  weakMapGet,
  weakMapHas,
  weakMapSet,
} from "../proc/intrinsics.ts"
import { hostTerminalStream, type RuntimeTerminalOutput } from "./terminal-output.js"
import { DeviceEndpoint, deviceUnitOf, runtimeTerminalOf } from "../core/slot-kind.js"
import { NodeKinds } from "../core/node-kinds.js"
import { SyntheticName, SyntheticKind } from "../core/synthetic-names.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"

type TerminalTarget = HostTerminalTarget
interface TerminalToken {
  kind: "web-terminal"
  target: TerminalTarget
  /** The destination is presented to guests as a pipe, as captured output is on Unix. */
  pipe?: true
}
interface NullDeviceToken {
  kind: "null-device"
  fdflags: number
}
type ClaimedSyntheticFileToken = SyntheticFileToken & BootstrapClaimed
// A remapped fd is not a new destination. Imported terminals retain their provenance across
// codec instances and later generations; WeakMap entries disappear with their local streams.
const targets = new WeakMapConstructor<Stream, TerminalTarget>()
// Host destinations a guest sees as pipes. They keep their target, so their writes still reach
// the same host output, but fd_kind and fdstat report a pipe and isatty is false.
const pipeDestinations = new WeakMapConstructor<Stream, true>()
const NOSYS = 52

/** A pipe-kind stream at fd `target` that a codec exports as that host destination. */
export function hostPipeDestination(target: TerminalTarget, stream: Stream): Stream {
  if (stream.kind !== NodeKinds.PIPE) throw new TypeError("host pipe destination must be a pipe")
  weakMapSet(targets, stream, target)
  weakMapSet(pipeDestinations, stream, true)
  return stream
}

/** Both token import and slot adoption keep the original page destination across later transfers. */
function destinationStream(
  target: TerminalTarget,
  pipe: boolean | undefined,
  output: RuntimeTerminalOutput | undefined,
  checkActive?: () => void,
): Stream {
  if (pipe)
    return hostPipeDestination(
      target,
      hostTerminalStream(target, output, checkActive, NodeKinds.PIPE),
    )
  const stream = hostTerminalStream(target, output, checkActive)
  weakMapSet(targets, stream, target)
  return stream
}

/** Only a named page destination can travel. An opaque callback stays in its original realm. */
export function installRuntimeTerminals(
  table: DescriptorTable,
  output: RuntimeTerminalOutput | undefined,
  checkActive?: () => void,
): void {
  table.setDeviceMaterializer(DeviceEndpoint.HOST_STREAM, (slot) => {
    const terminal = runtimeTerminalOf(deviceUnitOf(slot.endpointId))
    if (!terminal) return undefined
    return destinationStream(terminal.target, terminal.pipe, output, checkActive)
  })
}

export interface RuntimeTerminalCodecOptions {
  fallback: WorkerDescriptorCodec
  /** Initial default stdio only. Existing imported provenance wins over the current fd number. */
  descriptors?: DescriptorTable
  /** Host destination for unresolved terminal targets. Writes report exactly what it accepted. */
  output?: RuntimeTerminalOutput
  checkActive?(): void
}
function hasTokenKind(value: unknown, kind: string): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === kind
}

export function isSyntheticFileTokenRecord(value: unknown): value is Record<string, unknown> {
  return hasTokenKind(value, ResourceKind.SYNTHETIC_FILE)
}

function validateFdflags(value: Record<string, unknown>, label: string): number {
  const fdflags = value.fdflags
  if (typeof fdflags !== "number" || !Number.isInteger(fdflags) || fdflags < 0 || fdflags > 31)
    throw new TypeError(`invalid ${label} flags`)
  return fdflags
}

function nullDeviceToken(value: unknown): NullDeviceToken | undefined {
  if (!hasTokenKind(value, SyntheticKind.NULL_DEVICE)) return
  validateFdflags(value, "null device")
  return value as unknown as NullDeviceToken
}

function syntheticFileToken(value: unknown): ClaimedSyntheticFileToken | undefined {
  if (!isSyntheticFileTokenRecord(value)) return
  const { file, text } = value
  if (!isSyntheticFileName(file) || typeof text !== "string" || !isSyntheticFileText(file, text))
    throw new TypeError("invalid synthetic file token")
  const offset = value.offset
  if (!isSharedArrayBuffer(offset) || sharedArrayBufferByteLength(offset) !== 8)
    throw new TypeError("invalid synthetic file offset")
  validateFdflags(value, "synthetic file")
  return value as unknown as ClaimedSyntheticFileToken
}

function terminalToken(value: unknown): TerminalToken | undefined {
  if (!hasTokenKind(value, "web-terminal")) return
  if (
    value.target !== HostTerminalTarget.STDIN &&
    value.target !== HostTerminalTarget.STDOUT &&
    value.target !== HostTerminalTarget.STDERR
  )
    throw new TypeError("invalid browser terminal target")
  if ("pipe" in value && value.pipe !== true) throw new TypeError("invalid browser terminal kind")
  return value as unknown as TerminalToken
}
export function createRuntimeTerminalCodec(
  options: RuntimeTerminalCodecOptions,
): WorkerDescriptorCodec {
  // A peek, not a lookup: only this table's own terminals, never a staged slot it would adopt.
  for (const fd of [0, 1, 2] as const) {
    const resource = options.descriptors?.peek(fd)?.resource
    if (resource?.kind === NodeKinds.TERMINAL && !weakMapHas(targets, resource))
      weakMapSet(targets, resource, fd)
  }
  return {
    export(descriptor, pid) {
      const resource = descriptor.resource
      if (resource.kind === NodeKinds.DEVICE && resource.device === SyntheticName.NULL)
        return markInlinePlainToken({
          kind: SyntheticKind.NULL_DEVICE,
          fdflags: resource.fdflags ?? 0,
        } satisfies NullDeviceToken)
      if (
        resource.kind === NodeKinds.DEVICE &&
        resource.device === SyntheticKind.SYNTHETIC_FILE &&
        resource.virtualFile
      )
        return {
          kind: ResourceKind.SYNTHETIC_FILE,
          file: resource.virtualFile.file,
          text: resource.virtualFile.text,
          offset: shareSyntheticFileOffset(resource.virtualFile),
          fdflags: resource.fdflags ?? 0,
        } satisfies SyntheticFileToken
      if (resource.kind !== NodeKinds.TERMINAL && resource.kind !== NodeKinds.PIPE)
        return options.fallback.export(descriptor, pid)
      const target = weakMapGet(targets, resource)
      if (
        target === undefined &&
        (resource.kind === NodeKinds.PIPE || isInstance(resource, TtyEndpoint))
      )
        return options.fallback.export(descriptor, pid)
      // Arbitrary callback terminals cannot be cloned: only known destination provenance
      // transfers. A receiving executor may resolve that destination to an interactive stream.
      if (target === undefined)
        throw new ProcessError(NOSYS, "terminal has no transferable browser destination")
      if (weakMapHas(pipeDestinations, resource))
        return markInlinePlainToken({
          kind: "web-terminal",
          target,
          pipe: true,
        } satisfies TerminalToken)
      return markInlinePlainToken({ kind: "web-terminal", target } satisfies TerminalToken)
    },
    import(value, pid) {
      const nullDevice = nullDeviceToken(value)
      if (nullDevice) return new OpenDescription(createNullDevice(nullDevice.fdflags))
      const synthetic = syntheticFileToken(value)
      if (synthetic) {
        requireBootstrapClaim(synthetic)
        return new OpenDescription(
          createSyntheticFile(synthetic.file, synthetic.text, synthetic.fdflags, synthetic.offset),
        )
      }
      const token = terminalToken(value)
      if (!token) return options.fallback.import(value, pid)
      return new OpenDescription(
        destinationStream(token.target, token.pipe, options.output, options.checkActive),
      )
    },
    discard(value) {
      if (nullDeviceToken(value) || syntheticFileToken(value) || terminalToken(value)) return
      options.fallback.discard(value)
    },
  }
}

export type { RuntimeTerminalOutput } from "./terminal-output.js"
