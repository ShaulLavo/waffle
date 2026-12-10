// The `libc-dns` cases the Bun suite and the browser runner both check: which programs run with
// which records, the output each must print, and the exchanges the forwarder must have made.
export const DNS = "/bin/dns";
export const HOSTS_PATH = "/etc/hosts";

/** One registered program and the record its launch carries, if any. */
interface Program {
  readonly path: string;
  /** Tag of the record; who.test answers `who` in its zone. */
  readonly tag?: string;
  readonly who?: string;
}

/** One run of a program, concurrent with the case's other runs. */
interface Run {
  readonly path: string;
  readonly args: readonly string[];
  readonly stdout: string;
}

export interface DnsCase {
  readonly name: string;
  readonly programs: readonly Program[];
  readonly runs: readonly Run[];
  /** A physical /etc/hosts written before the runs. */
  readonly hosts?: string;
  /** How many exchanges the records made for each name. */
  readonly exchanges: Readonly<Record<string, number>>;
}

const withRecord = [{ path: DNS, tag: "A", who: "192.0.2.1" }];

export const dnsCases: readonly DnsCase[] = [
  {
    name: "lookup",
    programs: withRecord,
    runs: [
      {
        path: DNS,
        args: ["lookup"],
        stdout: [
          "numeric v4: 192.0.2.1:80",
          "numeric v6: [2001:db8::1]:80",
          "passive: 0.0.0.0:8080 [::]:8080",
          "numerichost name: EAI_NONAME",
          "inet: 192.0.2.10",
          "inet6: [2001:db8::10]",
          "unspec: [2001:db8::10] 192.0.2.10",
          "addrconfig: [2001:db8::10] 192.0.2.10",
          "no aaaa: EAI_NODATA",
          "nxdomain: EAI_NONAME",
          // getnameinfo names port 53 from the synthetic /etc/services.
          "ptr: a.test domain",
          "no ptr: 192.0.2.99 domain",
          "no ptr namereqd: EAI_NONAME",
          "numeric: 192.0.2.10 53",
          "mx: 10 mail.mx.test",
          "txt: hello world",
          "gethostbyname a.test: 192.0.2.10",
          "gethostbyname nx.test: h_errno 1",
          "",
        ].join("\n"),
      },
    ],
    exchanges: { "192.0.2.1": 0, "nx.test": 3 },
  },
  {
    name: "big",
    programs: withRecord,
    runs: [{ path: DNS, args: ["big"], stdout: "big: 6000\n" }],
    // The UDP query gets TC; the TCP retry gets the answer.
    exchanges: { "big.test": 2 },
  },
  {
    name: "trunc",
    programs: withRecord,
    runs: [
      {
        path: DNS,
        args: ["trunc"],
        stdout: "udp: truncated from 127.0.0.1:53\nres_send: full length returned\n",
      },
    ],
    // The raw query, then res_send's UDP query and its TCP retry.
    exchanges: { "medium.test": 3 },
  },
  {
    name: "mapped",
    programs: withRecord,
    runs: [{ path: DNS, args: ["mapped"], stdout: "mapped: answered from ::ffff:127.0.0.1:53\n" }],
    exchanges: { "a.test": 1 },
  },
  {
    name: "no egress",
    programs: [{ path: DNS }],
    runs: [{ path: DNS, args: ["name", "a.test"], stdout: "a.test: EAI_AGAIN\n" }],
    exchanges: { "a.test": 0 },
  },
  {
    name: "mismatch",
    programs: withRecord,
    runs: [{ path: DNS, args: ["name", "mismatch.test"], stdout: "mismatch.test: EAI_AGAIN\n" }],
    exchanges: {},
  },
  {
    name: "hosts",
    programs: withRecord,
    hosts: "192.0.2.77 override.test\n",
    runs: [
      { path: DNS, args: ["name", "override.test"], stdout: "override.test: 192.0.2.77\n" },
      // The physical file replaces the synthetic one whole, so localhost goes to DNS.
      { path: DNS, args: ["name", "localhost"], stdout: "localhost: EAI_NONAME\n" },
    ],
    exchanges: { "override.test": 0, localhost: 1 },
  },
  {
    name: "synthetic hosts",
    programs: withRecord,
    runs: [
      { path: DNS, args: ["both", "localhost"], stdout: "localhost: [::1] 127.0.0.1\n" },
      { path: DNS, args: ["host", "localhost"], stdout: "gethostbyname localhost: 127.0.0.1\n" },
    ],
    exchanges: { localhost: 0 },
  },
  {
    name: "services",
    programs: withRecord,
    runs: [
      {
        path: DNS,
        args: ["services"],
        stdout: [
          "ssh/tcp: 22",
          "domain/udp: 53",
          "443/tcp: https",
          "nosuch/tcp: none",
          "http service: 192.0.2.1:80",
          "",
        ].join("\n"),
      },
    ],
    exchanges: {},
  },
  {
    name: "files",
    programs: withRecord,
    runs: [
      {
        path: DNS,
        args: ["files"],
        stdout: [
          "resolv.conf: nameserver 127.0.0.1",
          "machine-id: 32 lowercase hex digits",
          "hosts: regular 1, mode 444",
          "write hosts: EACCES",
          "stat /etc: ENOENT",
          "",
        ].join("\n"),
      },
    ],
    exchanges: {},
  },
  {
    name: "two roots",
    programs: [
      { path: "/bin/dns-a", tag: "A", who: "192.0.2.1" },
      { path: "/bin/dns-b", tag: "B", who: "192.0.2.2" },
    ],
    runs: [
      { path: "/bin/dns-a", args: ["name", "who.test"], stdout: "who.test: 192.0.2.1\n" },
      { path: "/bin/dns-b", args: ["name", "who.test"], stdout: "who.test: 192.0.2.2\n" },
    ],
    exchanges: { "who.test": 2 },
  },
];

/** A case's exchange counts that differ from what the world recorded, as text. */
export function exchangeMismatches(
  expected: Readonly<Record<string, number>>,
  count: (name: string) => number,
): string[] {
  return Object.entries(expected)
    .filter(([name, want]) => count(name) !== want)
    .map(([name, want]) => `${name}: ${count(name)} exchanges, expected ${want}`);
}
