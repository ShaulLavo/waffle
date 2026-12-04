/**
 * Report how the exported `workspaces` singleton fails when the page cannot construct a
 * `BroadcastChannel`. The intrinsic is captured when Waffle loads, so it is replaced first.
 */
const failure = new Error("BroadcastChannel unavailable");
globalThis.BroadcastChannel = class {
  constructor() {
    throw failure;
  }
} as unknown as typeof BroadcastChannel;

async function main(): Promise<string> {
  const { workspaces } = await import("../../workspaces.js");

  let outcome: string;
  try {
    outcome = await workspaces.open("00000000-0000-4000-8000-000000000001").then(
      () => "fulfilled",
      (error: unknown) => (error === failure ? "rejected with the channel error" : String(error)),
    );
  } catch (error) {
    outcome = `threw synchronously: ${String(error)}`;
  }
  return outcome;
}

void main().then((outcome) => {
  process.stdout.write(JSON.stringify({ outcome }));
  process.exit(0);
});
