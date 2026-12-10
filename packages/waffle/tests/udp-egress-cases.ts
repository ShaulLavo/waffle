// The `libc-udp-egress` cases the browser runner checks in each engine; the Bun suite in
// `network-egress-udp-libc.test.ts` runs the same modes against host UDP peers.
export const UDP = "/bin/udp";
const SPAWNER = "/bin/spawner";

/** Which built fixture a program runs, and the record its launch carries. */
interface Program {
  readonly path: string;
  readonly spawner?: boolean;
  readonly tag?: string;
}

/** One case: the programs, what runs, and the output that must appear. */
export interface UdpCase {
  readonly name: string;
  readonly programs: readonly Program[];
  readonly args: readonly string[];
  readonly path?: string;
  readonly gate?: boolean;
  readonly stdout: string;
  readonly tags: readonly string[];
}

/** Each mode, with its programs, their records and the output and associations it must show. */
export const udpCases: readonly UdpCase[] = [
  {
    name: "echo",
    programs: [{ path: UDP, tag: "A" }],
    args: ["echo"],
    stdout: "echo: ok\n",
    tags: ["A"],
  },
  {
    name: "nonblock",
    programs: [{ path: UDP, tag: "A" }],
    args: ["nonblock"],
    stdout: "nonblock: ok\n",
    tags: ["A"],
  },
  {
    name: "commit",
    programs: [{ path: UDP, tag: "A" }],
    args: ["commit"],
    gate: true,
    stdout: "full\ncommit: ok\n",
    tags: ["A"],
  },
  {
    name: "drop",
    programs: [{ path: UDP, tag: "A" }],
    args: ["drop"],
    stdout: "drop: kept 4 of 16\n",
    tags: ["A", "A"],
  },
  {
    name: "bound",
    programs: [
      { path: UDP, tag: "A" },
      { path: "/bin/udp-same" },
      { path: "/bin/udp-other", tag: "B" },
    ],
    args: ["bound", "/bin/udp-same", "/bin/udp-other"],
    stdout: "use: ok\nuse: eacces, own ok\nbound: ok\n",
    tags: ["A", "B"],
  },
  {
    name: "spawned",
    programs: [{ path: UDP }, { path: SPAWNER, spawner: true, tag: "A" }],
    path: SPAWNER,
    args: [UDP, "echo"],
    stdout: "echo: ok\n",
    tags: ["A"],
  },
  {
    name: "release",
    programs: [{ path: UDP, tag: "A" }],
    args: ["release"],
    stdout: "release: ok\n",
    tags: ["A", "A"],
  },
  {
    name: "leave",
    programs: [{ path: UDP, tag: "A" }],
    args: ["leave"],
    stdout: "leave: ok\n",
    tags: ["A"],
  },
];
