import type {
  RuntimeNetworkListener,
  RuntimeNetworkListenerHandle,
  RuntimeNetworkProcessOwner,
} from "../browser/net/listeners.js";
import { PreviewRouter } from "../browser/preview.js";
import { createRuntime, type RuntimeNetwork } from "../index.js";
import { networkGuest } from "./network-browser.js";

const firstPort = 32140;
const secondPort = 32141;
const manualPort = 32142;
const router = new PreviewRouter({ baseURL: location.origin, prefix: "/_net" });
const runtime = createRuntime({ filesystem: { workerURL: "/network-fs.js", mode: "memory" } });
const network = runtime.network();
const guests = new Set<ReturnType<typeof networkGuest>>();
const channel = new BroadcastChannel("listener-test");
const advertisement = Promise.withResolvers<RuntimeNetworkListener[]>();
channel.onmessage = ({ data }) => advertisement.resolve(data);
const lease = Promise.withResolvers<void>();

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

async function server(owner?: RuntimeNetworkProcessOwner) {
  const guest = networkGuest(await network, router, { owner });
  guests.add(guest);
  await guest.ready;
  return guest;
}

async function acquire() {
  const acquired = Promise.withResolvers<void>();
  void navigator.locks
    .request("listener-test", () => {
      acquired.resolve();
      return lease.promise;
    })
    .catch(acquired.reject);
  await acquired.promise;
}

async function open(guest: Awaited<ReturnType<typeof server>>, port: number) {
  const listener = await guest.call({ op: "listen", port });
  check(typeof listener === "number" && listener > 0, `Bind ${port} failed`);
  return listener;
}

function listenerAt(network: RuntimeNetwork, port: number): RuntimeNetworkListener {
  const listener = network.getListenerSnapshot().find(({ route }) => route.port === port);
  check(listener, `Snapshot omitted port ${port}`);
  return listener;
}

async function checkHTTP(
  network: RuntimeNetwork,
  handle: RuntimeNetworkListenerHandle,
  guest: Awaited<ReturnType<typeof server>>,
  listener: number,
  target: string,
) {
  const route = network.resolveListener(handle);
  check(route, "Listener route missing on its owning runtime");
  const response = Promise.withResolvers<string>();
  const decoder = new TextDecoder();
  let body = "";
  check(
    route.request(
      { method: "GET", target, headers: [], body: null },
      {
        head: ({ status }) => check(status === 200, `Unexpected HTTP status ${status}`),
        data: (chunk) => {
          body += decoder.decode(chunk, { stream: true });
        },
        end: () => response.resolve(body + decoder.decode()),
        error: (error) => response.reject(Error(error)),
      },
    ),
    "Owner could not route its listener",
  );
  const [text] = await Promise.all([response.promise, guest.call({ op: "serve", listener })]);
  check(JSON.parse(text).first === `GET ${target} HTTP/1.1`, `Wrong response for ${target}`);
}

async function jobLifecycle() {
  const current = await network;
  const manual = await server();
  await open(manual, manualPort);
  let task: { guest: Awaited<ReturnType<typeof server>>; listener: number } | undefined;
  runtime.registerHostAdapter("listener-test", async (context) => {
    const guest = await server(context);
    const listener = await open(guest, firstPort);
    await open(guest, secondPort);
    check(context.started(), "Listener process entry was revoked");
    task = { guest, listener };
    return { terminate: guest.retire };
  });
  await runtime.filesystem.writeFile("/listener-test", "test program");
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  runtime.registerProgram("/listener-test", {
    adapter: "listener-test",
    module,
    cooperative: true,
  });
  const supervisor = await (await runtime.processes()).ready();
  const root = supervisor.createRoot();
  async function start() {
    const pid = supervisor.reserveSpawn(root, {
      executable: "/listener-test",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
    });
    await supervisor.start(pid);
    const process = supervisor.get(pid);
    check(process && task, "Server process failed to start");
    const { job } = process;
    const first = listenerAt(current, firstPort);
    const second = listenerAt(current, secondPort);
    for (const { owner } of [first, second]) {
      check(
        owner.kind === "process" && owner.pid === pid && owner.job === job,
        `Listener has the wrong owner for process ${pid} in job ${job}`,
      );
    }
    await checkHTTP(current, first.route, task.guest, task.listener, `/job-${job}`);
    return { pid, job, first };
  }
  const initial = await start();
  const releases = Promise.withResolvers<void>();
  const unsubscribe = current.subscribeListeners(() => {
    if (current.getListenerSnapshot().length === 1) releases.resolve();
  });
  try {
    supervisor.killJob(initial.job, 9);
    check(
      (await supervisor.waitForExit(root, initial.pid)).kind === "signaled",
      "Job termination failed",
    );
    await releases.promise;
  } finally {
    unsubscribe();
  }
  check(
    listenerAt(current, manualPort).owner.kind === "manual",
    "Manual listener lost its attribution",
  );
  const replacement = await start();
  check(replacement.job !== initial.job, "Restart reused the old job");
  check(
    replacement.first.route.generation !== initial.first.route.generation,
    "Restart reused the route",
  );
  check(!current.resolveListener(initial.first.route), "Restart revived the old route");
}

const listenerBrowserControl = {
  async own() {
    await acquire();
    await jobLifecycle();
    const current = await network;
    const listeners = current.getListenerSnapshot();
    channel.postMessage(listeners);
    return listeners;
  },
  async observe() {
    const current = await network;
    check(current.getListenerSnapshot().length === 0, "Peer runtime saw another tab's listeners");
    const listeners = await advertisement.promise;
    check(listeners.length === 3, "Peer did not receive all advertised listeners");
    for (const { route } of listeners)
      check(!current.resolveListener(route), "Peer resolved another runtime's route");
    return listeners;
  },
  async takeOver() {
    await acquire();
    const current = await network;
    const remote = (await advertisement.promise).find(({ route }) => route.port === firstPort);
    check(remote, "Peer did not receive the old route");
    const guest = await server();
    const listener = await open(guest, firstPort);
    const local = listenerAt(current, firstPort);
    check(local.route.runtimeId !== remote.route.runtimeId, "Takeover reused the old runtime ID");
    check(!current.resolveListener(remote.route), "Takeover revived the remote route");
    await checkHTTP(current, local.route, guest, listener, "/after-takeover");
    return local;
  },
  async dispose() {
    try {
      for (const guest of guests) guest.retire();
      await runtime.dispose();
    } finally {
      channel.close();
      lease.resolve();
    }
  },
};

declare global {
  interface Window {
    listenerBrowserControl: typeof listenerBrowserControl;
  }
}

window.listenerBrowserControl = listenerBrowserControl;
