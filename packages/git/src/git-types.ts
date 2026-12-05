export interface GitInvocation {
  /** Arguments after `git`, without a shell parser or executable name. */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdout: (bytes: Uint8Array) => void | Promise<void>;
  readonly stderr: (bytes: Uint8Array) => void | Promise<void>;
}

/** The command backend's entry point. `dist/git-command.d.ts` declares `runGit` with this type,
 * so a consumer's type check never reaches the backend's dependencies. */
export type RunGit = (fs: GitFilesystem, invocation: GitInvocation) => Promise<number>;

export interface GitInstallation {
  /** Run a local command in the page. `waffle-git/program` installs the same backend on PATH. */
  run(invocation: GitInvocation): Promise<number>;
  /** Stop admission and join accepted commands; never dispose the caller's Runtime. */
  dispose(): Promise<void>;
}

export interface GitStat {
  readonly mode: number;
  readonly size: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  /** Exact times, which upstream prefers to the millisecond doubles when given. */
  readonly mtimeSeconds?: number;
  readonly mtimeNanoseconds?: number;
  readonly ctimeSeconds?: number;
  readonly ctimeNanoseconds?: number;
  readonly uid: number;
  readonly gid: number;
  readonly dev: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** The user and groups a filesystem checks permissions for, as `access` sees them. */
export interface GitCaller {
  readonly uid: number;
  readonly gid: number;
  readonly groups: readonly number[];
}

/** The upstream promise-FS operations used by the local command backend. */
export interface GitFilesystem {
  /** Who the filesystem checks permissions for; absent when it has no users. */
  readonly caller?: GitCaller;
  readonly promises: {
    readFile(path: string, encoding?: string | { encoding?: string }): Promise<Uint8Array | string>;
    /** `flag: "wx"` creates the file exclusively, failing with code `EEXIST` if it exists. */
    writeFile(path: string, data: Uint8Array | string, options?: { flag?: "wx" }): Promise<void>;
    /** Replace `to` with `from` in one step, as POSIX `rename` does. */
    rename(from: string, to: string): Promise<void>;
    unlink(path: string): Promise<void>;
    readdir(path: string): Promise<string[]>;
    mkdir(path: string): Promise<void>;
    rmdir(path: string): Promise<void>;
    stat(path: string): Promise<GitStat>;
    lstat(path: string): Promise<GitStat>;
    readlink(path: string): Promise<string>;
    /** The target is bytes when it comes from a blob: a POSIX link target need not be UTF-8. */
    symlink(target: string | Uint8Array, path: string): Promise<void>;
    /** The canonical absolute path, symbolic links resolved, as POSIX `realpath`. */
    realpath(path: string): Promise<string>;
  };
}
