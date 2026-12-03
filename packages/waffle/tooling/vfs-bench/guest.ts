import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.ts";
import { GuestIO, guestFixture } from "../vfs-guest.ts";
import { STEPS, type GuestStep, type StepResult } from "./workloads.ts";

/** The page's request: run one step over a freshly connected lane, like a new process. */
export interface GuestRequest {
  readonly step: GuestStep;
  readonly connection: VfsConnection;
}

export type GuestReply =
  | ({ readonly ok: true; readonly ms: number; readonly calls: number } & StepResult)
  | { readonly ok: false; readonly error: string };

const module = new WebAssembly.Module(guestFixture());
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<GuestRequest>) => void) | null;
  postMessage(message: GuestReply): void;
};

async function run({ step, connection }: GuestRequest): Promise<GuestReply> {
  const fs = new VfsRuntimeClient(connection);
  const io = new GuestIO(fs, module);
  try {
    const started = performance.now();
    const result = await STEPS[step](io);
    return { ok: true, ms: performance.now() - started, calls: io.calls, ...result };
  } finally {
    io.dispose();
    fs.dispose();
  }
}

scope.onmessage = (event) => {
  void run(event.data).then(
    (reply) => scope.postMessage(reply),
    (error: unknown) =>
      scope.postMessage({
        ok: false,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }),
  );
};
