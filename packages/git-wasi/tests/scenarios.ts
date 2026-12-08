// Frozen S3 local Git scenario list (Wafflify-v6-regrounded.md §6 S3):
// 46 unchanged local scenarios + 4 replaced scenarios with controlled Wasm/native twins = 50,
// plus the 4 added S3 scenarios.
import { FixtureName, type FixtureId } from "./fixtures.ts";

export interface NativePathField {
  readonly stream: "stdout" | "stderr";
  readonly before: string;
  readonly virtualPath: string;
  readonly after: string;
  readonly base?: "root" | "nativeBin";
}

export interface RequiredTrace2Child {
  readonly argv: readonly string[];
  readonly cmdName: string;
  readonly requireNoShell?: boolean;
}

export type ScenarioStep =
  | {
      readonly kind: "git";
      readonly args: readonly string[];
      readonly cwd?: string;
      readonly clearEnv?: readonly string[];
      readonly pty?: boolean;
      readonly markerFile?: string;
      readonly requireTrace2Child?: RequiredTrace2Child;
      readonly nativePathFields?: readonly NativePathField[];
      readonly expectExit?: number;
      readonly expectStdoutPrefix?: string;
      readonly expectStderrExact?: string;
      readonly verifyPackPrefix?: string;
    }
  | { readonly kind: "write"; readonly path: string; readonly text: string }
  | { readonly kind: "remove"; readonly path: string }
  | { readonly kind: "mkdir"; readonly path: string }
  | { readonly kind: "install-hook"; readonly path: string; readonly fixture: FixtureId };

export interface GitScenario {
  readonly name: string;
  readonly area: string;
  readonly steps: readonly ScenarioStep[];
}

const g = (...args: string[]): ScenarioStep => ({ kind: "git", args });
const w = (path: string, text: string): ScenarioStep => ({ kind: "write", path, text });
const rm = (path: string): ScenarioStep => ({ kind: "remove", path });

const base: readonly ScenarioStep[] = [
  g("init", "-q", "-b", "main"),
  w("a.txt", "one\ntwo\nthree\n"),
  w("dir/b.txt", "bee\n"),
  g("add", "."),
  g("commit", "-q", "-m", "initial"),
];

const withBranch: readonly ScenarioStep[] = base.concat([
  g("switch", "-q", "-c", "topic"),
  w("a.txt", "one\ntwo\nthree\nfour\n"),
  g("commit", "-q", "-am", "topic edit"),
  g("switch", "-q", "main"),
  w("dir/b.txt", "bee\nbuzz\n"),
  g("commit", "-q", "-am", "main edit"),
]);

const conflict: readonly ScenarioStep[] = base.concat([
  g("switch", "-q", "-c", "topic"),
  w("a.txt", "one\nTOPIC\nthree\n"),
  g("commit", "-q", "-am", "topic"),
  g("switch", "-q", "main"),
  w("a.txt", "one\nMAIN\nthree\n"),
  g("commit", "-q", "-am", "main"),
]);

export const LOCAL_SCENARIOS: readonly GitScenario[] = [
  {
    name: "init-status",
    area: "status",
    steps: [
      {
        kind: "git",
        args: ["init", "-b", "main"],
        nativePathFields: [
          {
            stream: "stdout",
            before: "Initialized empty Git repository in ",
            virtualPath: "/repo/.git/",
            after: "\n",
          },
        ],
      },
      g("status"),
    ],
  },
  {
    name: "status-untracked",
    area: "status",
    steps: base.concat([
      w("new.txt", "n\n"),
      w("a.txt", "x\n"),
      g("status"),
      g("status", "--porcelain=v2", "--branch"),
      g("status", "-s", "-uall"),
    ]),
  },
  {
    name: "status-ignored",
    area: "status",
    steps: base.concat([
      w(".gitignore", "*.log\n"),
      w("x.log", "l\n"),
      g("status", "--ignored", "-s"),
    ]),
  },
  {
    name: "add-patterns",
    area: "add",
    steps: [
      g("init", "-q"),
      w("a.c", "1\n"),
      w("b.h", "2\n"),
      w("d/e.c", "3\n"),
      g("add", "*.c"),
      g("ls-files", "-s"),
      g("add", "-A"),
      g("ls-files", "-s"),
    ],
  },
  {
    name: "add-update-remove",
    area: "add",
    steps: base.concat([
      rm("a.txt"),
      w("dir/b.txt", "changed\n"),
      g("add", "-u"),
      g("status", "-s"),
      g("diff", "--cached", "--stat"),
    ]),
  },
  {
    name: "add-intent-to-add",
    area: "add",
    steps: base.concat([w("n.txt", "n\n"), g("add", "-N", "n.txt"), g("diff"), g("status", "-s")]),
  },
  {
    name: "add-chmod",
    area: "add",
    steps: base.concat([g("update-index", "--chmod=+x", "a.txt"), g("ls-files", "-s", "a.txt")]),
  },
  {
    name: "commit-basic",
    area: "commit",
    steps: base.concat([
      g("log", "--format=%H %an %ad %s"),
      g("cat-file", "-p", "HEAD"),
      g("cat-file", "-p", "HEAD^{tree}"),
    ]),
  },
  {
    name: "commit-amend",
    area: "commit",
    steps: base.concat([
      w("a.txt", "z\n"),
      g("commit", "-q", "-a", "--amend", "-m", "amended"),
      g("log", "--oneline"),
      g("reflog"),
    ]),
  },
  {
    name: "commit-editor-colon",
    area: "commit",
    steps: base.concat([w("a.txt", "q\n"), g("commit", "-a", "-m", "msg", "-e")]),
  },
  {
    name: "commit-editor-spawn",
    area: "commit",
    steps: base.concat([
      w("a.txt", "q\n"),
      {
        kind: "git",
        args: ["-c", "core.editor=true", "commit", "-a"],
        clearEnv: ["GIT_EDITOR"],
      },
    ]),
  },
  {
    name: "commit-hook-exec",
    area: "commit",
    steps: base.concat([
      { kind: "install-hook", path: ".git/hooks/pre-commit", fixture: FixtureName.HOOK },
      w("a.txt", "hook-pass\n"),
      g("commit", "-q", "-am", "hooked-pass"),
      w(".hook-fail", "reject\n"),
      w("a.txt", "hook-fail\n"),
      g("commit", "-q", "-am", "hooked-fail"),
      g("log", "--oneline"),
    ]),
  },
  {
    name: "diff-worktree",
    area: "diff",
    steps: base.concat([
      w("a.txt", "one\n2\nthree\n"),
      g("diff"),
      g("diff", "--stat"),
      g("diff", "--word-diff"),
      g("diff", "--name-status"),
    ]),
  },
  {
    name: "diff-commits",
    area: "diff",
    steps: withBranch.concat([
      g("diff", "main", "topic"),
      g("diff", "main...topic", "--numstat"),
      g("diff-tree", "-r", "-p", "HEAD"),
    ]),
  },
  {
    name: "diff-rename",
    area: "diff",
    steps: base.concat([
      g("mv", "a.txt", "renamed.txt"),
      g("diff", "--cached", "-M", "--summary"),
      g("commit", "-q", "-m", "mv"),
      g("log", "--follow", "--oneline", "--", "renamed.txt"),
    ]),
  },
  {
    name: "diff-no-index",
    area: "diff",
    steps: [w("x", "1\n2\n"), w("y", "1\n3\n"), g("diff", "--no-index", "x", "y")],
  },
  {
    name: "diff-external",
    area: "diff",
    steps: base.concat([w("a.txt", "e\n"), g("-c", "diff.external=true", "diff")]),
  },
  {
    name: "diff-textconv",
    area: "diff",
    steps: base.concat([
      g("config", "diff.tconv.textconv", FixtureName.TEXTCONV),
      w(".gitattributes", "*.tc diff=tconv\n"),
      w("sample.tc", "hello world\n"),
      g("add", "."),
      g("commit", "-q", "-m", "add-tc"),
      w("sample.tc", "hello waffle\n"),
      g("diff", "--", "sample.tc"),
    ]),
  },
  {
    name: "log-formats",
    area: "log",
    steps: withBranch.concat([
      g("log", "--all", "--graph", "--oneline", "--decorate"),
      g("log", "--format=%h %p %ae %ar%n%b", "-n", "2"),
      g("log", "--stat", "-p", "-1"),
      g("shortlog", "-sn", "--all"),
    ]),
  },
  {
    name: "log-pathspec",
    area: "log",
    steps: withBranch.concat([
      g("log", "--oneline", "--all", "--", "dir"),
      g("log", "-S", "four", "--oneline", "--all"),
      g("rev-list", "--count", "--all"),
    ]),
  },
  {
    name: "log-pager-pty",
    area: "log",
    steps: base.concat([
      {
        kind: "git",
        args: ["-c", `core.pager=${FixtureName.PAGER}`, "log", "-1"],
        clearEnv: ["GIT_PAGER"],
        pty: true,
        markerFile: "/tmp/pager-marker.txt",
      },
    ]),
  },
  {
    name: "merge-ff",
    area: "merge",
    steps: base.concat([
      g("switch", "-q", "-c", "t"),
      w("c.txt", "c\n"),
      g("add", "c.txt"),
      g("commit", "-q", "-m", "c"),
      g("switch", "-q", "main"),
      g("merge", "t"),
      g("log", "--oneline"),
    ]),
  },
  {
    name: "merge-3way",
    area: "merge",
    steps: withBranch.concat([
      g("merge", "--no-edit", "topic"),
      g("log", "--graph", "--oneline"),
      g("cat-file", "-p", "HEAD"),
    ]),
  },
  {
    name: "merge-conflict",
    area: "merge",
    steps: conflict.concat([
      g("merge", "topic"),
      g("status", "-s"),
      g("diff"),
      g("ls-files", "-u"),
      w("a.txt", "one\nRESOLVED\nthree\n"),
      g("add", "a.txt"),
      g("commit", "-q", "--no-edit"),
      g("log", "--oneline", "--graph"),
    ]),
  },
  {
    name: "merge-abort",
    area: "merge",
    steps: conflict.concat([g("merge", "topic"), g("merge", "--abort"), g("status", "-s")]),
  },
  {
    name: "merge-strategy-ours",
    area: "merge",
    steps: conflict.concat([
      g("merge", "-s", "ours", "--no-edit", "topic"),
      g("cat-file", "-p", "HEAD:a.txt"),
    ]),
  },
  {
    name: "merge-octopus",
    area: "merge",
    steps: withBranch.concat([
      g("branch", "t2", "topic~1"),
      g("switch", "-q", "t2"),
      w("o.txt", "o\n"),
      g("add", "o.txt"),
      g("commit", "-q", "-m", "o"),
      g("switch", "-q", "main"),
      g("merge", "--no-edit", "topic", "t2"),
      g("log", "--oneline", "--graph"),
    ]),
  },
  {
    name: "checkout-branch",
    area: "checkout",
    steps: withBranch.concat([
      g("checkout", "topic"),
      g("status", "-sb"),
      g("checkout", "-"),
      g("checkout", "HEAD~1"),
      g("status"),
    ]),
  },
  {
    name: "checkout-paths",
    area: "checkout",
    steps: base.concat([
      w("a.txt", "dirty\n"),
      g("checkout", "--", "a.txt"),
      g("status", "-s"),
      g("restore", "--source=HEAD", "dir"),
      g("checkout", "-b", "nb"),
      g("branch", "-vv"),
    ]),
  },
  {
    name: "checkout-refuse-dirty",
    area: "checkout",
    steps: withBranch.concat([w("a.txt", "dirty\n"), g("checkout", "topic")]),
  },
  {
    name: "switch-detach-orphan",
    area: "checkout",
    steps: base.concat([
      g("switch", "--detach", "HEAD"),
      g("switch", "--orphan", "o"),
      g("status", "-s"),
    ]),
  },
  {
    name: "stash-push-pop",
    area: "stash",
    steps: base.concat([
      w("a.txt", "s\n"),
      w("u.txt", "u\n"),
      g("stash", "push", "-u", "-m", "wip"),
      g("stash", "list"),
      g("status", "-s"),
      g("stash", "show", "-p"),
      g("stash", "pop"),
      g("status", "-s"),
    ]),
  },
  {
    name: "stash-index-apply",
    area: "stash",
    steps: base.concat([
      w("a.txt", "staged\n"),
      g("add", "a.txt"),
      w("a.txt", "unstaged\n"),
      g("stash"),
      g("stash", "apply", "--index"),
      g("diff"),
      g("diff", "--cached"),
      g("stash", "drop"),
      g("stash", "list"),
    ]),
  },
  {
    name: "stash-branch-keep-index",
    area: "stash",
    steps: base.concat([
      w("a.txt", "k\n"),
      g("add", "a.txt"),
      w("dir/b.txt", "kk\n"),
      g("stash", "--keep-index"),
      g("status", "-s"),
      g("stash", "branch", "sb"),
      g("status", "-s"),
    ]),
  },
  {
    name: "branch-tag",
    area: "refs",
    steps: withBranch.concat([
      g("branch", "-a", "-v"),
      g("tag", "v1"),
      g("tag", "-a", "v2", "-m", "ann"),
      g("describe", "--tags"),
      g("for-each-ref", "--format=%(refname) %(objecttype)"),
      g("branch", "-D", "topic"),
      g("show-ref"),
    ]),
  },
  {
    name: "reset-modes",
    area: "refs",
    steps: withBranch.concat([
      g("reset", "--soft", "HEAD~1"),
      g("status", "-s"),
      g("reset", "--mixed"),
      g("status", "-s"),
      g("reset", "--hard", "topic"),
      g("log", "--oneline"),
    ]),
  },
  {
    name: "rm-mv-clean",
    area: "worktree",
    steps: base.concat([
      g("rm", "-q", "a.txt"),
      g("mv", "dir", "dir2"),
      w("junk", "j\n"),
      g("clean", "-n"),
      g("clean", "-f"),
      g("status", "-s"),
    ]),
  },
  {
    name: "cherry-pick-revert",
    area: "sequencer",
    steps: withBranch.concat([
      g("cherry-pick", "topic"),
      g("revert", "--no-edit", "HEAD"),
      g("log", "--oneline"),
    ]),
  },
  {
    name: "rebase",
    area: "sequencer",
    steps: withBranch.concat([
      g("switch", "-q", "topic"),
      g("rebase", "main"),
      g("log", "--oneline", "--graph"),
    ]),
  },
  {
    name: "rebase-interactive-exec",
    area: "sequencer",
    steps: withBranch.concat([g("switch", "-q", "topic"), g("rebase", "--exec", "true", "main")]),
  },
  {
    name: "blame-grep-show",
    area: "query",
    steps: withBranch.concat([
      g("blame", "a.txt"),
      g("grep", "-n", "e"),
      g("show", "--stat", "HEAD"),
      g("show", "topic:a.txt"),
      g("ls-tree", "-r", "HEAD"),
    ]),
  },
  {
    name: "plumbing",
    area: "query",
    steps: base.concat([
      g("hash-object", "-w", "a.txt"),
      g("write-tree"),
      {
        kind: "git",
        args: ["rev-parse", "HEAD", "HEAD^{tree}", "--git-dir", "--show-toplevel"],
        nativePathFields: [
          { stream: "stdout", before: ".git\n", virtualPath: "/repo", after: "\n" },
        ],
      },
      g("count-objects", "-v"),
      g("fsck", "--full"),
      g("cat-file", "--batch-check", "--batch-all-objects"),
    ]),
  },
  {
    name: "config",
    area: "config",
    steps: base.concat([
      g("config", "user.name", "X"),
      g("config", "--get", "user.name"),
      g("config", "-l", "--local"),
      g("config", "--unset", "user.name"),
      g("config", "alias.st", "status -s"),
      w("a.txt", "q\n"),
      g("st"),
    ]),
  },
  {
    name: "config-bang-alias-direct",
    area: "config",
    steps: base.concat([
      g("config", "alias.hi", `!${FixtureName.MARKER}`),
      g("hi", "alpha", "beta"),
    ]),
  },
  {
    name: "apply-format-patch-am",
    area: "patch",
    steps: withBranch.concat([
      g("format-patch", "-1", "topic", "--stdout"),
      g("diff", "main", "topic", "--binary"),
      {
        kind: "git",
        args: ["format-patch", "-1", "topic", "-o", "/p"],
        nativePathFields: [
          { stream: "stdout", before: "", virtualPath: "/p/0001-topic-edit.patch", after: "\n" },
        ],
      },
      g("am", "/p/0001-topic-edit.patch"),
      g("log", "--oneline", "-2"),
    ]),
  },
  {
    name: "notes-bisect",
    area: "misc",
    steps: withBranch.concat([
      g("notes", "add", "-m", "note"),
      g("notes", "show"),
      g("bisect", "start", "main", "main~1"),
      g("bisect", "reset"),
    ]),
  },
  {
    name: "worktree-add",
    area: "worktree",
    steps: withBranch.concat([
      g("worktree", "add", "-q", "/wt", "topic"),
      {
        kind: "git",
        args: ["worktree", "list"],
        nativePathFields: [
          { stream: "stdout", before: "", virtualPath: "/repo", after: " " },
          { stream: "stdout", before: "\n", virtualPath: "/wt", after: " " },
        ],
      },
      g("-C", "/wt", "status", "-s"),
    ]),
  },
  {
    name: "gc-repack",
    area: "maintenance",
    steps: withBranch.concat([
      g("repack", "-a", "-d", "-q"),
      g("count-objects", "-v"),
      g("gc", "-q"),
      g("pack-refs", "--all"),
      g("fsck"),
    ]),
  },
  {
    name: "pack-objects-direct",
    area: "maintenance",
    steps: withBranch.concat([
      {
        kind: "git",
        args: ["pack-objects", "-q", "--all", "--revs", "--stdout"],
        expectExit: 0,
        expectStdoutPrefix: "PACK\x00\x00\x00\x02",
      },
      {
        kind: "git",
        args: ["pack-objects", "-q", "--all", "--revs", "/pk"],
        expectExit: 0,
        verifyPackPrefix: "/pk",
      },
    ]),
  },
  {
    name: "archive-bundle",
    area: "misc",
    steps: withBranch.concat([
      g("archive", "--format=tar", "-o", "/a.tar", "HEAD"),
      g("bundle", "create", "/b.bundle", "--all"),
      {
        kind: "git",
        args: ["bundle", "verify", "/b.bundle"],
        nativePathFields: [
          { stream: "stderr", before: "", virtualPath: "/b.bundle", after: " is okay\n" },
        ],
      },
    ]),
  },
];

export const ADDED_SCENARIOS: readonly GitScenario[] = [
  {
    name: "missing-external-slash",
    area: "s3-added",
    steps: base.concat([w("a.txt", "changed\n"), g("-c", "diff.external=/no/such/helper", "diff")]),
  },
  {
    name: "git-cmd-self-exec",
    area: "s3-added",
    steps: base.concat([
      {
        kind: "git",
        args: ["fsck", "--full"],
        expectExit: 0,
        requireTrace2Child: {
          argv: ["git", "refs", "verify"],
          cmdName: "refs",
          requireNoShell: true,
        },
      },
    ]),
  },
  {
    name: "successor-command-cwd",
    area: "s3-added",
    steps: withBranch.concat([
      {
        kind: "install-hook",
        path: ".git/hooks/post-checkout",
        fixture: FixtureName.CWD_SUCCESSOR,
      },
      {
        kind: "git",
        args: ["worktree", "add", "-q", "/wt-child", "topic"],
        expectExit: 0,
        expectStderrExact: "cwd=/wt-child\n",
        nativePathFields: [
          { stream: "stderr", before: "cwd=", virtualPath: "/wt-child", after: "\n" },
        ],
      },
    ]),
  },
  {
    name: "non-executable-binding-eacces",
    area: "s3-added",
    steps: base.concat([
      w("a.txt", "changed\n"),
      {
        kind: "git",
        args: ["-c", `diff.external=/usr/bin/${FixtureName.NOEXEC}`, "diff"],
        nativePathFields: [
          {
            stream: "stderr",
            before: "cannot exec '",
            virtualPath: `/usr/bin/${FixtureName.NOEXEC}`,
            after: "': ",
            base: "nativeBin",
          },
        ],
      },
    ]),
  },
];
