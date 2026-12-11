// The files Waffle serves in a root's `/etc` without storing them (docs/host-abi.md, "Synthetic
// /etc files"). Every lookup path (ordinary WASI opens, cooperative opens, staged spawn opens,
// probes, stat and access) consults this one table; a physical file at the same path always wins.
import { objectFreeze, reflectApply } from "../proc/intrinsics/core.ts"
import type { FileStat } from "./filesystem.js"
import { NodeKinds } from "./node-kinds.js"

const stringCharCodeAt = String.prototype.charCodeAt

/** The directory every synthetic file lives in, as a root-relative name and as a guest path. */
export const SyntheticDirectory = objectFreeze({ NAME: "etc", PATH: "/etc" } as const)

/** The names of the synthetic files inside {@link SyntheticDirectory}. */
export const SyntheticFile = objectFreeze({
  MACHINE_ID: "machine-id",
  HOSTS: "hosts",
  RESOLV_CONF: "resolv.conf",
  SERVICES: "services",
} as const)
export type SyntheticFileName = (typeof SyntheticFile)[keyof typeof SyntheticFile]

/** When a root serves an entry. */
const SyntheticCondition = objectFreeze({
  /** Every root, persistent roots included. */
  ALWAYS: "always",
  /** Roots with a machine ID: a memory root, or any root given `filesystem.machineId`. */
  MACHINE_ID: "machine-id",
} as const)
type SyntheticCondition = (typeof SyntheticCondition)[keyof typeof SyntheticCondition]

/** Byte length of a machine-id(5) value: 32 lowercase hexadecimal characters. */
const MACHINE_ID_LENGTH = 32
const LINE_FEED = "\n"

// musl reads /etc/hosts by name, never through NSS; both loopback families name localhost.
const HOSTS_TEXT = ["127.0.0.1\tlocalhost", "::1\tlocalhost ip6-localhost ip6-loopback", ""].join(
  LINE_FEED,
)

// The kernel DNS forwarder (browser/net/dns-forwarder.ts) listens on 127.0.0.1:53. The options
// are musl's defaults written out: one 2 s forwarder exchange leaves room for a TC-to-TCP retry.
const RESOLV_CONF_TEXT = ["nameserver 127.0.0.1", "options timeout:5 attempts:2", ""].join(
  LINE_FEED,
)

// Common service names and ports from the IANA Service Name and Transport Protocol Port Number
// Registry (https://www.iana.org/assignments/service-names-port-numbers), with only the
// transports the registry lists for each. Not derived from any distribution's services file.
const SERVICES: readonly (readonly [name: string, port: number, protocols: string])[] = [
  ["echo", 7, "tcp udp"],
  ["discard", 9, "tcp udp"],
  ["daytime", 13, "tcp udp"],
  ["ftp-data", 20, "tcp udp"],
  ["ftp", 21, "tcp udp"],
  ["ssh", 22, "tcp udp"],
  ["telnet", 23, "tcp udp"],
  ["smtp", 25, "tcp udp"],
  ["time", 37, "tcp udp"],
  ["domain", 53, "tcp udp"],
  ["bootps", 67, "tcp udp"],
  ["bootpc", 68, "tcp udp"],
  ["tftp", 69, "tcp udp"],
  ["finger", 79, "tcp udp"],
  ["http", 80, "tcp udp"],
  ["kerberos", 88, "tcp udp"],
  ["pop3", 110, "tcp udp"],
  ["sunrpc", 111, "tcp udp"],
  ["nntp", 119, "tcp udp"],
  ["ntp", 123, "tcp udp"],
  ["imap", 143, "tcp"],
  ["snmp", 161, "tcp udp"],
  ["snmptrap", 162, "tcp udp"],
  ["irc", 194, "tcp udp"],
  ["ldap", 389, "tcp udp"],
  ["https", 443, "tcp udp"],
  ["submissions", 465, "tcp"],
  ["syslog", 514, "udp"],
  ["submission", 587, "tcp udp"],
  ["ldaps", 636, "tcp udp"],
  ["rsync", 873, "tcp udp"],
  ["imaps", 993, "tcp"],
  ["pop3s", 995, "tcp udp"],
  ["mysql", 3306, "tcp udp"],
  ["postgresql", 5432, "tcp udp"],
  ["http-alt", 8080, "tcp udp"],
]

let servicesCache: string | undefined

function servicesText(): string {
  if (servicesCache !== undefined) return servicesCache
  const lines: string[] = []
  for (const [name, port, protocols] of SERVICES) {
    for (const protocol of protocols.split(" ")) lines.push(`${name}\t${port}/${protocol}`)
  }
  lines.push("")
  servicesCache = lines.join(LINE_FEED)
  return servicesCache
}

interface SyntheticFileEntry {
  /** The file's number on the kernel authority lane's stage reply. */
  readonly code: number
  /** Inode number; outside the range any physical backend assigns. */
  readonly ino: number
  readonly condition: SyntheticCondition
  /** The file's text on a root whose machine ID is `machineId`; called only when served. */
  text(machineId: string | undefined): string
}

const SYNTHETIC_FILES: Readonly<Record<SyntheticFileName, SyntheticFileEntry>> = objectFreeze({
  [SyntheticFile.MACHINE_ID]: {
    code: 1,
    ino: 0x7fff_fffe,
    condition: SyntheticCondition.MACHINE_ID,
    text: (machineId: string | undefined) => `${machineId}${LINE_FEED}`,
  },
  [SyntheticFile.HOSTS]: {
    code: 2,
    ino: 0x7fff_fffd,
    condition: SyntheticCondition.ALWAYS,
    text: () => HOSTS_TEXT,
  },
  [SyntheticFile.RESOLV_CONF]: {
    code: 3,
    ino: 0x7fff_fffc,
    condition: SyntheticCondition.ALWAYS,
    text: () => RESOLV_CONF_TEXT,
  },
  [SyntheticFile.SERVICES]: {
    code: 4,
    ino: 0x7fff_fffb,
    condition: SyntheticCondition.ALWAYS,
    text: servicesText,
  },
})

/**
 * The inode the null device reports when no filesystem entry stands behind it: next below the
 * synthetic files' inodes, outside the range any physical backend assigns.
 */
export const NULL_DEVICE_INODE = 0x7fff_fffa

/**
 * The `st_dev` of the nodes the runtime makes up itself: the synthetic files and the null device
 * with no filesystem entry. No filesystem instance takes it (vfs/device-ids.ts counts up from 1),
 * so none of their inodes can be taken for a file on a real filesystem.
 */
export const SYNTHETIC_DEVICE = 0x7fff_ffff

const SYNTHETIC_FILE_NAMES: readonly SyntheticFileName[] = objectFreeze([
  SyntheticFile.MACHINE_ID,
  SyntheticFile.HOSTS,
  SyntheticFile.RESOLV_CONF,
  SyntheticFile.SERVICES,
])

function isServed(entry: SyntheticFileEntry, hasMachineId: boolean): boolean {
  return entry.condition === SyntheticCondition.ALWAYS || hasMachineId
}

/** Whether `value` names an entry of the table, served or not. */
export function isSyntheticFileName(value: unknown): value is SyntheticFileName {
  return typeof value === "string" && SYNTHETIC_FILE_NAMES.includes(value as SyntheticFileName)
}

/** The table entry a directory entry `name` of `/etc` names on a root, if that root serves it. */
export function servedSyntheticFile(
  name: string,
  hasMachineId: boolean,
): SyntheticFileName | undefined {
  if (!isSyntheticFileName(name)) return undefined
  return isServed(SYNTHETIC_FILES[name], hasMachineId) ? name : undefined
}

/** Whether a path's text contains some entry's name; a cheap filter before a full lookup. */
export function mentionsSyntheticFile(path: string): boolean {
  for (let index = 0; index < SYNTHETIC_FILE_NAMES.length; index++) {
    if (path.includes(SYNTHETIC_FILE_NAMES[index]!)) return true
  }
  return false
}

/** The text a root with machine ID `machineId` serves for `file`, or undefined if it serves none. */
export function syntheticFileText(
  file: SyntheticFileName,
  machineId: string | undefined,
): string | undefined {
  const entry = SYNTHETIC_FILES[file]
  return isServed(entry, machineId !== undefined) ? entry.text(machineId) : undefined
}

/**
 * Whether `text` is what some root serves for `file`: the table's text for a fixed entry, or a
 * valid machine ID and newline for `/etc/machine-id`. Received descriptor tokens are checked
 * with this before a worker serves their bytes.
 */
export function isSyntheticFileText(file: SyntheticFileName, text: string): boolean {
  const id = text.slice(0, MACHINE_ID_LENGTH)
  return syntheticFileText(file, isValidMachineId(id) ? id : undefined) === text
}

export function syntheticFileInode(file: SyntheticFileName): number {
  return SYNTHETIC_FILES[file].ino
}

/** A synthetic file stats as a read-only regular file of `size` bytes, its text's length. */
export function syntheticFileStat(file: SyntheticFileName, size: number): FileStat {
  return {
    kind: NodeKinds.FILE,
    dev: SYNTHETIC_DEVICE,
    ino: syntheticFileInode(file),
    nlink: 1,
    size,
    atime: 0n,
    mtime: 0n,
    ctime: 0n,
    mode: 0o444,
  }
}

export function syntheticFileCode(file: SyntheticFileName): number {
  return SYNTHETIC_FILES[file].code
}

/**
 * The byte length of synthetic `file`'s text, the same on every root that serves it: a machine ID
 * is always 32 hexadecimal characters and a newline.
 */
export function syntheticFileLength(file: SyntheticFileName): number {
  if (file === SyntheticFile.MACHINE_ID) return MACHINE_ID_LENGTH + LINE_FEED.length
  return SYNTHETIC_FILES[file].text(undefined).length
}

export function syntheticFileFromCode(code: number): SyntheticFileName | undefined {
  for (let index = 0; index < SYNTHETIC_FILE_NAMES.length; index++) {
    const file = SYNTHETIC_FILE_NAMES[index]!
    if (SYNTHETIC_FILES[file].code === code) return file
  }
  return undefined
}

/** Validate a systemd machine-id(5) string: exactly 32 lowercase ASCII hex digits. */
function isValidMachineId(value: string): boolean {
  if (value.length !== MACHINE_ID_LENGTH) return false
  for (let i = 0; i < MACHINE_ID_LENGTH; i++) {
    const code = reflectApply(stringCharCodeAt, value, [i]) as number
    const isDigit = code >= 48 && code <= 57
    const isLowerHex = code >= 97 && code <= 102
    if (!isDigit && !isLowerHex) return false
  }
  return true
}

/** Assert a valid 32-char lowercase hex machine-id(5) string. */
export function validateMachineId(value: unknown): string {
  if (typeof value !== "string" || !isValidMachineId(value))
    throw new TypeError("machineId must be 32 lowercase hexadecimal characters")
  return value
}

/**
 * The machine ID a root serves, which is the machine-id entry's condition: an explicit value
 * always; otherwise a memory root gets one random value for its lifetime, shared by every lane,
 * and a persistent root, having no workspace identity to derive one from, gets none.
 */
export function rootMachineId(
  explicit: string | undefined,
  persistent: boolean,
): string | undefined {
  if (explicit !== undefined) return validateMachineId(explicit)
  if (persistent) return undefined
  return crypto.randomUUID().replaceAll("-", "")
}
