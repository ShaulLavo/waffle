import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  networkTranslatorPin,
  provisionNetworkTranslator,
  publishNetworkTranslator,
} from "./network-translator.js";

// A download that stalls is retried by Bun a bounded number of times, so a cold install can
// legitimately take over a minute. The deadline cancels work while its test still awaits it:
// at the cap, bun abandons the test and reports the rejection as unhandled.
const HANG_CAP = 120_000;
const DEADLINE = HANG_CAP - 10_000;
const deadline = () => AbortSignal.timeout(DEADLINE);
const TARBALL = "/binaryen/-/binaryen-132.0.0.tgz";
const silent = () =>
  new Response(new ReadableStream({ start: (stream) => stream.enqueue(new Uint8Array(16384)) }));
const gone = () => new Response("gone", { status: 404 });

// Provisions in a separate process against a loopback registry with an empty Bun cache. The
// deadline lives in that process, so it stops and awaits its own installer. This one never
// signals it, and removes the scratch directory only after it has exited.
async function provisionFromLoopback({
  answer,
  idleTimeout,
  deadlineMs = DEADLINE,
}: {
  answer: (attempt: number, provisioner: Bun.Subprocess) => Response | Promise<Response>;
  idleTimeout?: string;
  deadlineMs?: number;
}) {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "waffle-translator-loop-"));
  const tools = join(scratch, "tools");
  const requests: string[] = [];
  let registry: ReturnType<typeof Bun.serve> | undefined;
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname);
        return answer(requests.length, child!);
      },
    });
    const module = new URL("../tooling/network-translator.ts", import.meta.url).href;
    const script = `
      import {provisionNetworkTranslator} from ${JSON.stringify(module)};
      const deadline = AbortSignal.timeout(${deadlineMs});
      try {
        await provisionNetworkTranslator(${JSON.stringify(tools)}, deadline);
      } catch (error) {
        console.log(error === deadline.reason ? "aborted by deadline" : "provisioning failed");
        throw error;
      }
    `;
    child = Bun.spawn([process.execPath, "--eval", script], {
      env: {
        ...process.env,
        BUN_CONFIG_REGISTRY: registry.url.href,
        BUN_CONFIG_HTTP_IDLE_TIMEOUT: idleTimeout,
        BUN_INSTALL_CACHE_DIR: join(scratch, "bun-cache"),
        // Bun reads the lowercase name first, so an inherited value would win over NO_PROXY.
        no_proxy: "127.0.0.1",
        NO_PROXY: "127.0.0.1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const code = await child.exited;
    // An installer that outlived the provisioner still holds the pipes. Without a registry its
    // download fails, so it exits and the pipes close.
    await registry.stop(true);
    const [stdout, stderr] = await output;
    const signal = child.signalCode;
    return { code, signal, stdout, stderr, requests, staged: await readdir(tools) };
  } finally {
    await registry?.stop(true);
    await rm(scratch, { recursive: true, force: true });
  }
}

test(
  "pinned translator cold/concurrent/warm publication is immutable and corrupt pins fail",
  async () => {
    const scratch = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "waffle-translator-"));
    try {
      const cache = join(scratch, "tools");
      const signal = deadline();
      const producers = [
        provisionNetworkTranslator(cache, signal),
        provisionNetworkTranslator(cache, signal),
      ] as const;
      // Both must finish their own cleanup before this test removes the scratch directory.
      await Promise.allSettled(producers);
      const [first, second] = await Promise.all(producers);
      expect(first).toBe(second);
      expect(await provisionNetworkTranslator(cache, signal)).toBe(first);
      expect(
        (await readdir(cache)).filter((name) => name.startsWith(".network-translator-")),
      ).toEqual([]);
      for (const code of ["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"]) {
        const published = join(
          cache,
          `network-translator-${(await networkTranslatorPin()).slice(0, 16)}`,
        );
        await publishNetworkTranslator("owned-loser", published, async () => {
          throw Object.assign(Error("winner exists"), { code });
        });
        await expect(
          publishNetworkTranslator("owned-loser", join(cache, "absent"), async () => {
            throw Object.assign(Error("real filesystem failure"), { code });
          }),
        ).rejects.toThrow("real filesystem failure");
      }
      const bytes = await readFile(first);
      await writeFile(first, "corrupt published tool");
      await expect(provisionNetworkTranslator(cache)).rejects.toThrow("corrupt");
      expect(await readFile(first, "utf8")).toBe("corrupt published tool");
      await writeFile(first, bytes);
      expect(await provisionNetworkTranslator(cache)).toBe(first);
      // An incomplete published directory is never replaced, on POSIX or Windows.
      const incomplete = join(scratch, "incomplete");
      const published = join(
        incomplete,
        `network-translator-${(await networkTranslatorPin()).slice(0, 16)}`,
      );
      await cp(new URL("../tooling/network-translator", import.meta.url), published, {
        recursive: true,
      });
      await expect(provisionNetworkTranslator(incomplete)).rejects.toThrow();
      expect(await readdir(published)).toContain("bun.lock");
      console.log("translator cold/concurrent-cold/warm/corrupt/incomplete: pass");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  HANG_CAP,
);

test.concurrent(
  "a translator download that stops sending is dropped and retried",
  async () => {
    const result = await provisionFromLoopback({
      answer: (attempt) => (attempt === 1 ? silent() : gone()),
    });
    // A 404 is final, so it ends the install as soon as the retry reaches the registry.
    expect(result.requests).toEqual([TARBALL, TARBALL]);
    expect(result.stderr).toContain("404");
    expect(result.stdout).toContain("provisioning failed");
    expect(result.code).not.toBe(0);
    expect(result.staged).toEqual([]);
  },
  HANG_CAP,
);

test.concurrent(
  "an explicit Bun idle timeout outlasts the translator's default",
  async () => {
    // Longer than the default drops a silent connection after, shorter than the explicit value.
    const result = await provisionFromLoopback({
      idleTimeout: "60",
      answer: async () => {
        await Bun.sleep(18_000);
        return gone();
      },
    });
    expect(result.requests).toEqual([TARBALL]);
    expect(result.stderr).toContain("404");
    expect(result.stdout).toContain("provisioning failed");
  },
  HANG_CAP,
);

test.concurrent(
  "an expired provisioning deadline removes the staged install before its process exits",
  async () => {
    // An explicit long idle timeout leaves the deadline as the only thing that can end this.
    const result = await provisionFromLoopback({
      idleTimeout: "200",
      deadlineMs: 20_000,
      answer: silent,
    });
    expect(result.requests).toEqual([TARBALL]);
    expect(result.stdout).toContain("aborted by deadline");
    expect(result.code).not.toBe(0);
    expect(result.staged).toEqual([]);
  },
  HANG_CAP,
);

test.concurrent(
  "a provisioner killed during a stalled download does not hang the cleanup",
  async () => {
    // The installer survives the kill, waiting on a download that only the registry can end.
    const result = await provisionFromLoopback({
      idleTimeout: "200",
      answer: (_attempt, provisioner) => {
        provisioner.kill("SIGKILL");
        return silent();
      },
    });
    expect(result.signal).toBe("SIGKILL");
    expect(result.requests[0]).toBe(TARBALL);
  },
  HANG_CAP,
);

test("interrupted private installation cleans only its own temporary directory", async () => {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "waffle-translator-abort-"));
  const controller = new AbortController();
  try {
    const promise = provisionNetworkTranslator(scratch, controller.signal);
    // Abort after the producer creates its owned install, rather than a preflight-only abort.
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await readdir(scratch)).some((name) => name.startsWith(".network-translator-"))) break;
      await Bun.sleep(1);
    }
    controller.abort(Error("test interrupted"));
    await expect(promise).rejects.toThrow();
    expect(await readdir(scratch)).toEqual([]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("Binaryen is only an isolated producer pin, never a consumer dependency", async () => {
  const manifest: unknown = await Bun.file(new URL("../package.json", import.meta.url)).json();
  expect(JSON.stringify(manifest)).not.toContain('"binaryen"');
  expect(await Bun.file(new URL("../../../bun.lock", import.meta.url)).text()).not.toContain(
    '"binaryen"',
  );
  expect(
    await Bun.file(new URL("../tooling/network-translator/bun.lock", import.meta.url)).text(),
  ).toContain('"binaryen@132.0.0"');
});

test("SIGINT provisioning stops the child and removes its owned install", async () => {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "waffle-translator-signal-"));
  const module = new URL("../tooling/network-translator.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import {provisionNetworkTranslator} from ${JSON.stringify(module)}; await provisionNetworkTranslator(${JSON.stringify(scratch)});`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const output = new Response(child.stdout).text(),
    error = new Response(child.stderr).text();
  try {
    for (let attempt = 0; attempt < 2000; attempt++) {
      if ((await readdir(scratch)).some((name) => name.startsWith(".network-translator-"))) break;
      await Bun.sleep(1);
    }
    child.kill("SIGINT");
    expect(await child.exited).not.toBe(0);
    expect(await readdir(scratch)).toEqual([]);
    await Promise.all([output, error]);
  } finally {
    child.kill();
    await child.exited;
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);
