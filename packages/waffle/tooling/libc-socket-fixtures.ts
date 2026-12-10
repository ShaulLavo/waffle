import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";

export interface SocketFixtureContext {
  readonly repo: string;
  readonly root: string;
  readonly sdk: string;
  readonly run: (command: string[]) => Promise<void>;
}

/** Builds and statically checks the POSIX sockets fixtures linked against `waffle-sockets.o`. */
export async function buildSocketFixtures(
  ctx: SocketFixtureContext,
  sysroot: string,
  commandCwdObject: string,
  processObject: string,
  wasm: readonly string[],
): Promise<void> {
  const { repo, root, sdk, run } = ctx;
  const socketsObject = join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o");
  assert.ok(existsSync(socketsObject), `Missing POSIX sockets object: ${socketsObject}`);
  await run(
    wasm.concat([
      "-Wextra",
      "-Wl,--gc-sections",
      "-Wl,--wrap=malloc",
      "-Wl,--wrap=free",
      join(repo, "tests/fixtures/libc-sockets.c"),
      commandCwdObject,
      processObject,
      socketsObject,
      "-o",
      join(root, "libc-sockets.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      "-Wextra",
      "-Wl,--gc-sections",
      join(repo, "tests/fixtures/libc-udp.c"),
      commandCwdObject,
      processObject,
      socketsObject,
      "-o",
      join(root, "libc-udp.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      "-Wextra",
      "-Wl,--gc-sections",
      join(repo, "tests/fixtures/libc-udp-egress.c"),
      commandCwdObject,
      processObject,
      socketsObject,
      "-o",
      join(root, "libc-udp-egress.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      "-Wextra",
      "-Wl,--gc-sections",
      join(repo, "tests/fixtures/libc-dns.c"),
      commandCwdObject,
      processObject,
      socketsObject,
      "-o",
      join(root, "libc-dns.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      "-Wextra",
      "-Wl,--gc-sections",
      join(repo, "tests/fixtures/libc-udp-relay.c"),
      commandCwdObject,
      processObject,
      socketsObject,
      "-o",
      join(root, "libc-udp-relay.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      "-Wextra",
      join(repo, "tests/fixtures/libc-egress-spawner.c"),
      commandCwdObject,
      processObject,
      "-o",
      join(root, "libc-egress-spawner.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-sockets-stock.c"),
      "-o",
      join(root, "libc-sockets-stock.wasm"),
    ]),
  );
  const gcUnused = join(root, "libc-sockets-gc-unused.c");
  writeFileSync(
    gcUnused,
    '#include <stdio.h>\nint main(void){puts("libc-sockets-gc: ok");return 0;}\n',
  );
  await run(
    wasm.concat([
      "-Wl,--gc-sections",
      gcUnused,
      socketsObject,
      "-o",
      join(root, "libc-sockets-gc-unused.wasm"),
    ]),
  );
  const pairOnly = join(root, "libc-sockets-pair-only.c");
  writeFileSync(
    pairOnly,
    [
      "#include <sys/socket.h>",
      "int main(void){int sv[2];char b='a';if(socketpair(AF_UNIX,SOCK_STREAM,0,sv)!=0)return 1;",
      "if(send(sv[0],&b,1,0)!=1)return 2;if(recv(sv[1],&b,1,0)!=1)return 3;return 0;}",
      "",
    ].join("\n"),
  );
  await run(
    wasm.concat([
      "-Wl,--gc-sections",
      pairOnly,
      socketsObject,
      "-o",
      join(root, "libc-sockets-pair-only.wasm"),
    ]),
  );
  verifyWasiGuest(join(root, "libc-sockets-stock.wasm"), {
    sdk,
    commandCwd: "none",
    runtimeProc: "none",
    runtimeNet: "none",
  });
  // The egress spawner spawns without a socket lane: its link must not import runtime_net.
  verifyWasiGuest(join(root, "libc-egress-spawner.wasm"), { sdk, runtimeNet: "none" });
  verifyWasiGuest(join(root, "libc-sockets-gc-unused.wasm"), {
    sdk,
    commandCwd: "none",
    runtimeProc: "none",
    runtimeNet: "none",
  });
  // Sockets-only link (without waffle-command-cwd.o) passes commandCwd: "none",
  // and fails only when runtimeNet: "none" is requested explicitly.
  verifyWasiGuest(join(root, "libc-sockets-pair-only.wasm"), {
    sdk,
    commandCwd: "none",
    runtimeProc: "none",
  });
  assert.throws(
    () =>
      verifyWasiGuest(join(root, "libc-sockets-pair-only.wasm"), {
        sdk,
        commandCwd: "none",
        runtimeProc: "none",
        runtimeNet: "none",
      }),
    /must not import runtime_net\./,
  );
}
