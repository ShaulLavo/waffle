/**
 * Programs of the process-group scenarios (docs/processes.md, "Process groups"). Each scenario
 * program records i32 results and writes them to stdout when it finishes; a byte on stderr is a
 * marker the host uses to open its launch gate. Programs under `PG_GATED` launch only after the
 * scenario's first marker, so a signal sent before it reaches a reserved child.
 */
export const PG = {
  spin: "/bin/pg-spin",
  gatedSpin: "/bin/pg-gated-spin",
  gatedTrue: "/bin/pg-gated-true",
  execOk: "/bin/pg-exec-ok",
  execBad: "/bin/pg-exec-bad",
  mover: "/bin/pg-mover",
  host: "/bin/pg-host",
  attrs: "/bin/pg-attrs",
  reserved: "/bin/pg-reserved",
  execRace: "/bin/pg-exec-race",
  execFail: "/bin/pg-exec-fail",
  move: "/bin/pg-move",
  thread: "/bin/pg-thread",
  threads: "/bin/pg-threads",
} as const;
export const PG_GATED: readonly string[] = [PG.gatedSpin, PG.gatedTrue];
/** The programs a scenario runs as its root. */
export const PG_SCENARIOS = [
  PG.host,
  PG.attrs,
  PG.reserved,
  PG.execRace,
  PG.execFail,
  PG.move,
  PG.threads,
];
