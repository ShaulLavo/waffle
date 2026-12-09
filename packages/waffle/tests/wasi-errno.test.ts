import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { unixCode } from "../browser/net/unix-status.js";
import { ProcessErrno } from "../core/control/errors.js";
import { FilesystemError } from "../core/filesystem.js";
import * as WasiConstants from "../core/wasi/constants.js";
import * as WasiErrno from "../core/control/errno.js";
import { ErrnoName } from "../core/control/errno-name.js";
import { wasiErrnoFromCode, wasiErrnoName } from "../core/control/errno-names.js";
import { GroupErrno } from "../group/protocol.js";
import { PipeErrno } from "../proc/pipe/control.js";
import { failures, startFailureErrno } from "../proc/start-errno.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { fsErrno } from "../vfs/runtime-bridge.js";
import { mapErrno } from "../vfs/wasi/adapter-helpers.js";
import { posixToWasiErrno, wasiErrnoFromError } from "../vfs/wasi/errno-map.js";

describe("canonical WASI errno table and POSIX-to-WASI translation", () => {
  test("keeps Linux POSIX errno numbers distinct from WASI Preview1 wire numbers", () => {
    expect(Errno.ENOENT).toBe(2);
    expect(WasiErrno.ENOENT).toBe(44);
    expect(posixToWasiErrno(Errno.ENOENT)).toBe(WasiErrno.ENOENT);

    expect(Errno.EACCES).toBe(13);
    expect(WasiErrno.EACCES).toBe(2);
    expect(posixToWasiErrno(Errno.EACCES)).toBe(WasiErrno.EACCES);

    expect(Errno.EAGAIN).toBe(11);
    expect(WasiErrno.EAGAIN).toBe(6);
    expect(posixToWasiErrno(Errno.EAGAIN)).toBe(WasiErrno.EAGAIN);

    expect(Errno.EINVAL).toBe(22);
    expect(WasiErrno.EINVAL).toBe(28);
    expect(posixToWasiErrno(Errno.EINVAL)).toBe(WasiErrno.EINVAL);

    expect(posixToWasiErrno(0)).toBe(WasiErrno.SUCCESS);
    expect(posixToWasiErrno(9999)).toBe(WasiErrno.EIO);
  });

  test("unifies fsErrno and mapErrno onto wasiErrnoFromError", () => {
    expect(fsErrno).toBe(wasiErrnoFromError);
    expect(mapErrno).toBe(wasiErrnoFromError);

    expect(wasiErrnoFromError(new FilesystemError(WasiErrno.ENOTCAPABLE))).toBe(
      WasiErrno.ENOTCAPABLE,
    );
    expect(wasiErrnoFromError(new VfsErrnoError(Errno.EEXIST, "exists"))).toBe(WasiErrno.EEXIST);
    expect(wasiErrnoFromError(new VfsErrnoError(Errno.ENOTEMPTY, "not empty"))).toBe(
      WasiErrno.ENOTEMPTY,
    );
    expect(
      wasiErrnoFromError(Object.assign(new Error("spoofed"), { name: "VfsErrnoError", errno: 2 })),
    ).toBe(WasiErrno.EIO);
    expect(wasiErrnoFromError(new Error("generic"))).toBe(WasiErrno.EIO);
  });

  test("the shared errno names key both the WASI lookup and the startup failure table", () => {
    const wasi = {
      EACCES: WasiErrno.EACCES,
      ELOOP: WasiErrno.ELOOP,
      ENOENT: WasiErrno.ENOENT,
      ENOEXEC: WasiErrno.ENOEXEC,
      ENOTDIR: WasiErrno.ENOTDIR,
    };
    const names = Object.keys(ErrnoName) as (keyof typeof ErrnoName)[];
    expect<string[]>(names.toSorted()).toEqual(Object.keys(wasi).toSorted());
    for (const name of names) {
      expect(ErrnoName[name]).toBe(name);
      expect(wasiErrnoName(wasi[name])).toBe(ErrnoName[name]);
      expect(wasiErrnoFromCode(ErrnoName[name])).toBe(wasi[name]);
      expect(Object.hasOwn(failures, ErrnoName[name])).toBe(true);
      expect(startFailureErrno(ErrnoName[name])).toBe(wasi[name]);
    }
  });

  test("name/code lookups round-trip canonical WASI errnos and reject prototype keys", () => {
    expect(wasiErrnoName(WasiErrno.ECONNREFUSED)).toBe("ECONNREFUSED");
    expect(wasiErrnoName(WasiErrno.ENOTCAPABLE)).toBe("ENOTCAPABLE");
    expect(wasiErrnoName(9999)).toBeUndefined();

    expect(wasiErrnoFromCode("ECONNREFUSED")).toBe(WasiErrno.ECONNREFUSED);
    expect(wasiErrnoFromCode("EPIPE")).toBe(WasiErrno.EPIPE);
    expect(wasiErrnoFromCode("NO_SUCH_ERRNO")).toBe(WasiErrno.EIO);
    expect(wasiErrnoFromCode("toString")).toBe(WasiErrno.EIO);
    expect(wasiErrnoFromCode("constructor", WasiErrno.EINVAL)).toBe(WasiErrno.EINVAL);
    expect(wasiErrnoFromCode(undefined)).toBe(WasiErrno.EIO);

    expect(unixCode(WasiErrno.EADDRINUSE)).toBe("EADDRINUSE");
    expect(unixCode(999)).toBe("EUNKNOWN999");
  });

  test("ProcessErrno, GroupErrno, PipeErrno, and WasiConstants agree with core/wasi/errno", () => {
    expect(ProcessErrno).toEqual({
      TOOBIG: WasiErrno.E2BIG,
      ACCES: WasiErrno.EACCES,
      AGAIN: WasiErrno.EAGAIN,
      BADF: WasiErrno.EBADF,
      CANCELED: WasiErrno.ECANCELED,
      CHILD: WasiErrno.ECHILD,
      INVAL: WasiErrno.EINVAL,
      NOMEM: WasiErrno.ENOMEM,
      NOTSUP: WasiErrno.ENOTSUP,
      NOTTY: WasiErrno.ENOTTY,
      PERM: WasiErrno.EPERM,
      SRCH: WasiErrno.ESRCH,
    });
    expect(GroupErrno).toEqual({
      AGAIN: WasiErrno.EAGAIN,
      BADF: WasiErrno.EBADF,
      INVAL: WasiErrno.EINVAL,
      NOMEM: WasiErrno.ENOMEM,
      SRCH: WasiErrno.ESRCH,
    });
    expect(PipeErrno).toEqual({
      AGAIN: WasiErrno.EAGAIN,
      BADF: WasiErrno.EBADF,
      INTR: WasiErrno.EINTR,
      INVAL: WasiErrno.EINVAL,
      NFILE: WasiErrno.ENFILE,
      PIPE: WasiErrno.EPIPE,
    });
    expect(WasiConstants.ENOTCAPABLE).toBe(WasiErrno.ENOTCAPABLE);
    expect(WasiConstants.ENOENT).toBe(WasiErrno.ENOENT);
    expect(WasiConstants.SUCCESS).toBe(WasiErrno.SUCCESS);
  });

  test("Node native TypeScript execution imports core/control/errors.ts and proc/pipe/control.ts cleanly", () => {
    const errorsUrl = new URL("../core/control/errors.ts", import.meta.url).href;
    const pipeUrl = new URL("../proc/pipe/control.ts", import.meta.url).href;
    const out = execFileSync(
      "node",
      [
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "-e",
        `const [{ ProcessErrno }, { PipeErrno }] = await Promise.all([import(${JSON.stringify(errorsUrl)}), import(${JSON.stringify(pipeUrl)})]); console.log(JSON.stringify({ badf: ProcessErrno.BADF, pipe: PipeErrno.PIPE }));`,
      ],
      { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" },
    );
    expect(JSON.parse(out.trim())).toEqual({ badf: WasiErrno.EBADF, pipe: WasiErrno.EPIPE });
  });
});
