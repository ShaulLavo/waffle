export const TTY = {
  duplex: "/bin/tty-duplex",
  duplexChild: "/bin/tty-duplex-child",
  ctrlc: "/bin/tty-ctrlc",
  ctrlcChild: "/bin/tty-ctrlc-child",
  grandchild: "/bin/tty-grandchild",
  grandchildMid: "/bin/tty-grandchild-mid",
  grandchildLeaf: "/bin/tty-grandchild-leaf",
  poll: "/bin/tty-poll",
} as const;

export const TTY_SCENARIOS: readonly string[] = [TTY.duplex, TTY.ctrlc, TTY.grandchild, TTY.poll];
