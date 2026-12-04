# Local Git

`waffle-git` runs local repository commands through isomorphic-git 1.44.5 on the embedding page's Waffle filesystem. It creates no runtime, process service, worker or executable marker. The Git core and text-diff library load on the first command from `dist/git-command.js`. Package preparation builds that self-contained asset with the verified upstream patch, so tarball consumers also receive the corrected backend.

The public exports contain TypeScript source. Node consumers need a loader or bundler that handles TypeScript inside `node_modules`; Node's built-in type stripping alone does not load dependency source there. Both exports support strip-only TypeScript loaders.

```ts
import { installGit } from "waffle-git";

const git = await installGit(runtime);
await runtime.filesystem.mkdirp("/project");
const status = await git.run({
  argv: ["init", "-b", "main"],
  cwd: "/project",
  env: {
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@example.invalid",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@example.invalid",
  },
  stdout: (bytes) => terminal.write(bytes),
  stderr: (bytes) => terminal.write(bytes),
});
await git.dispose();
```

Arguments exclude the executable name. Streams receive bytes and may return promises. `run` returns a numeric status. One installation per runtime serializes its commands; dispose closes admission, joins accepted commands and leaves the caller's filesystem and runtime alive. Edits through other filesystem users must finish before starting a Git command.

## Supported commands

| Command    | Local slice                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `init`     | Optional directory, `-b`/`--initial-branch`, SHA-1; no templates                                                                                                   |
| `add`      | Literal files/directories, `.`, `-A`, `-u`, `-f`; stages deletions                                                                                                 |
| `commit`   | Required `-m`, optional `--allow-empty`; environment identity/date or repository user config                                                                       |
| `status`   | Porcelain v1 with all untracked files, also the default output                                                                                                     |
| `log`      | Git's default layout (commit, author, author-zone date, indented message), `%s`, `%H`, `%h %s`, `%H %s` formats, `--oneline`, `--first-parent`, `-n`/`--max-count` |
| `diff`     | Index/worktree or `--cached`/`--staged`; unified UTF-8 text diff, binary notice, `--name-only`, `--no-prefix`, `--quiet`, `--exit-code`                            |
| `branch`   | List/current, create, delete `-d`/`-D`; no patterns                                                                                                                |
| `checkout` | Branch, revision (detached), remote-only branch guess, `-b`; refuses tracked edits that could be lost                                                              |
| `switch`   | Local branch, remote-only branch guess, `-c`/`--create`; same refusal as `checkout`                                                                                |
| `merge`    | Clean fast-forward and divergent merges, text conflict markers and index stages, `--abort`, resolution commits, `--ff-only`, `--no-ff`, `-m`                       |
| `stash`    | Push/list/apply/pop/drop/clear, `-u`/`--include-untracked`, `-m`, `--index` on apply/pop, `%gs` list format                                                        |
| `config`   | Repository-local `user.name` and `user.email` only                                                                                                                 |

Waffle's high-level filesystem API exposes regular files and directories, without executable mode control. This adapter rejects symlinks. It also rejects any file name that is not valid UTF-8, because isomorphic-git would store it under a different name: the command exits 128, names the path with each raw byte shown as `\xNN`, and stages nothing. Names read from an existing repository get the same refusal, since native Git can store any bytes. Before `add`, `commit`, `status`, `diff`, `checkout`, `switch`, `merge` or `stash` changes anything, it lists `.git/refs` and `.git/objects/pack`, reads the index without refreshing it, and walks every tree it will use: HEAD, the checkout or merge target, the merge bases, and every commit of the stash being applied. The clean-tree check before `checkout`, `switch`, `merge` and `stash apply` only reads; the checkout's own walk refreshes index stats, and every directory is listed before that first write. The checkout never walks an untracked directory that neither the target nor the index has, or a submodule's work tree below its top level. Listing refs refuses a raw ref name instead of showing no branches. A name that is not valid UTF-8 makes the command exit 128 with the index, objects, refs and worktree unchanged, and the message names the path from the repository root. Each command resolves a name once and uses that ref or commit for every later step. Names resolve with native Git's lookup order (`<name>`, `refs/<name>`, `refs/tags/<name>`, `refs/heads/<name>`, `refs/remotes/<name>`, `refs/remotes/<name>/HEAD`), counting only refs that resolve to an object, so a directory or a dangling symbolic ref is skipped. A full object ID, a unique object ID prefix, `@`, and `~<n>`/`^<n>` steps work as revisions; before a step, a prefix that several objects share resolves only when exactly one of them is a commit or a tag of one, and a step stops at a commit listed in `.git/shallow`. `checkout` and `switch` prefer a local branch; otherwise `checkout` detaches at the revision, and a name that resolves to nothing becomes a branch tracking the one configured remote's branch of that name, unless `checkout.guess` is false. `checkout` and `switch` read `checkout.guess` as native reads a boolean, and any other value exits 128. Each remote offers the first fetch refspec that maps the name. `checkout HEAD` and `checkout @` change nothing; with no commits yet they exit 1, as native does, after refusing a raw ref name. `-b`/`-c` refuse a start point that names several refs, and a start point that is also a branch name uses that branch. `merge` peels annotated tags, installs the current branch by its full ref, and, like native Git, does not create a local branch from a remote-tracking one. `rev-parse` uses the same lookup but refuses a name that names several refs. A branch created with `-b` from a remote-tracking branch does not record an upstream. Valid UTF-8 names keep their exact bytes, including a literal `�` and a leading U+FEFF. The repository may keep its metadata elsewhere: a `.git` file holding `gitdir: <path>`, as `git init --separate-git-dir` writes it, is followed as native `read_gitfile` reads it: only trailing line ends are stripped, a relative path is read from the work tree, and a target that is not a Git directory exits 128. Its exclude rules apply to `status` and `add`. No command lists an entry named `.git` or the metadata directory as work-tree content, even when that directory lives inside the work tree and however the working directory or gitfile spells its path, and naming either as a path is refused. A tree, index or new work-tree path with a component native Git reserves for `.git` on NTFS or HFS+ (`.GIT`, `.git `, `git~1`, `.g\u200cit`), or inside the metadata directory, makes `add`, `stash push -u`, `checkout`, `merge` and the other commands exit 128 with `invalid path '<path>'` before they write anything, so no checkout, merge or stash can install over metadata. `status` lists such names as untracked. A gitfile or `.git` symbolic link that resolves to the work tree itself exits 128; a metadata directory above the work tree works. A relative path operand is read by name from the working directory, and `add` refuses one beyond a symbolic link; an absolute one reaches the work tree by name or through a symbolic link to the work tree itself, as in native Git. `objects` and `refs` must be directories the caller may search, as native `is_git_directory` checks with `access(X_OK)`. A linked worktree from `git worktree add` exits 129, because its refs and objects live in a shared directory upstream does not read. Remotes, network relay, submodules, hooks, editors, filters, arbitrary config and Git aliases are outside this slice. Unsupported commands/options return an error. Conflicting text merges return 1 and leave real conflict stages and markers for `add` and `commit`, or `merge --abort`. Checkout and stash push reject an unfinished merge. Stash saves native-shaped worktree, index, and optional untracked commits. `apply --index` and `pop --index` restore every saved index path while preserving the saved worktree, including staged additions deleted before stashing. Apply and pop require the saved original HEAD and a clean tracked worktree; applying across different commits is not supported. Untracked collisions fail before saved files are restored. Ignored files are excluded from `-u`. Executable bits, symlinks, rename detection, complex file/directory conflicts, and recursive multi-base merges are not supported.

## The `git` program

`waffle-git/program` installs `/usr/bin/git` as an interpreter script: `#!/bin/bun` followed by `dist/git-cli.js`. Waffle's shebang admission runs it with the JavaScript interpreter already registered on the caller's Runtime (bun-wasm's `/bin/bun`), so shells, `Bun.spawn("git")` and any other process reach it on `PATH`. The CLI calls the same `runGit` backend with process argv, cwd, env and stdio, and uses the interpreter's `node:fs`, which is the shared Waffle filesystem. `node:fs` decodes directory entries lossily, so on POSIX hosts the CLI reads them as bytes and refuses a name that is not valid UTF-8 with the same `EILSEQ` message and exit 128; otherwise `add -A` would fail to find a file named `a\xff` as `a�`, or silently stage only a real `a�` beside it. Windows names are UTF-16, so the CLI lists them as the interpreter returns them. Command-line arguments reach the CLI already decoded by the interpreter, so a raw byte typed in an argument still arrives as U+FFFD: `branch -D` given `a\xff` deletes a branch named `a�`. It registers no executable, adapter or worker of its own.

```ts
import { installGitProgram, GIT_CLI_URL } from "waffle-git/program";

const git = await installGitProgram(runtime, { source: await (await fetch(GIT_CLI_URL)).text() });
// ... spawn /usr/bin/git through any process on the runtime
await git.dispose();
```

Installation writes the script once, exclusively; a foreign file at the path is a conflict. Dispose removes only the unchanged regular file with the inode this install created. Without a registered interpreter the spawn fails at admission. There is no native Git or stub-module fallback.

## Verification and source

`node scripts/test-git-local.ts` replays all four committed native-Git scenarios and 96 steps, plus binary preservation, stash deletion, collision, and refusal checks. `node scripts/test-git-browser.ts` (inherited from bash-web, not rerun in this package) repeats all 96 steps and tracked stash in Chromium on the actual Waffle filesystem. It checks first-use loading, zero process admission, command retirement, pending-output joins, reinstallation, and caller lifetime. Neither backend nor browser replay invokes native Git. `bun run --cwd packages/git test:browser` runs the six everyday commands in Chromium through both the API and `/usr/bin/git` on bun-wasm, on one Waffle filesystem. `npm run test:browser:lookup` has the Bash shell and `Bun.spawn(["git", ...])` find `git` by name on `PATH=/usr/bin:/bin` against one shared repository; it builds Bash from a staged source export (`GIT_BASH_SOURCE`) and its CI shell guest (`GIT_SHELL_GUEST`) as test composition only.

No scenarios are excluded. The fixture source and exact oracle environment are owned by `scripts/record-git-local.ts`; `node scripts/record-git-local.ts --check` audits its native recording without changing owner HOME/global config.

`scripts/patch-git-source.ts` verifies the pristine ESM/CJS hashes, adds module-local browser Buffer imports for the core and exported filesystem/index helpers, and fixes upstream `compareStats` to compare subsecond timestamps and rehash files in the racy-index window. The patch also uses `HEAD` in local conflict markers, completes clean index changes alongside conflicts, and preserves binary bytes and removes merged additions in upstream `abortMerge`. It decodes tree and index names strictly, so a name that is not valid UTF-8 is refused with `EILSEQ` instead of becoming U+FFFD. It is idempotent and refuses changed upstream source. It prevents same-sized edits within a second from appearing clean. The package license files remain in the dependency; `bun run --cwd packages/git notices` emits the complete bundled dependency notices.
