import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { fileTimeScenarios, type FileTimeScenario } from "./file-times-guest.js";

/** A guest Worker: synchronous WASI calls wait on the service in the parent thread. */
self.onmessage = ({
  data,
}: MessageEvent<{ connection: VfsConnection; scenario: FileTimeScenario }>) => {
  const fs = new VfsRuntimeClient(data.connection);
  let reply: unknown;
  try {
    reply = { value: fileTimeScenarios[data.scenario](fs) };
  } catch (error) {
    reply = { error: String(error) };
  } finally {
    fs.dispose();
  }
  self.postMessage(reply);
};
