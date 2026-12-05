import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gitAdaptations, renderGitNotice } from "../scripts/git-notice.ts";

const ledger = readFileSync(resolve(import.meta.dir, "../../../docs/bun-patches.md"), "utf8");

test("NOTICE matches the Git rows of the provenance ledger", () => {
  expect(readFileSync(resolve(import.meta.dir, "../NOTICE"), "utf8")).toBe(
    renderGitNotice(ledger),
  );
});

test("a Git path cited only in a linked section reaches NOTICE", () => {
  const groups = gitAdaptations(ledger);
  const log = groups.find((group) => group.files === "src/git-log-format.ts");
  expect(log?.upstream).toContain("builtin/log.c");
  const stash = groups.find((group) => group.files.startsWith("src/git-merge.ts"));
  expect(stash?.upstream).toContain("builtin/stash.c");
});

test("a ledger row citing another Git version or revision is refused", () => {
  const row = (citation: string) =>
    `| \`packages/git/src/x.ts\` | Adaptation | ${citation} (GPL-2.0): \`refs.c\` |\n`;
  expect(() => gitAdaptations(row("Git v2.55.0 at `a018953688f1b10bddf91bff8747068f5f4746a4`"))).toThrow(
    /cites Git v2\.55\.0/,
  );
  expect(() => gitAdaptations(row(`Git v2.56.0 at \`${"0".repeat(40)}\``))).toThrow(
    /cites Git revision/,
  );
  expect(() =>
    gitAdaptations("| `packages/git/src/x.ts` | Adaptation | Git v2.56.0: no path |\n"),
  ).toThrow(/names no Git source path/);
});
