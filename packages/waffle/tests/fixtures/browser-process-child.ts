import type { BrowserProcessBroker } from "../../browser/process-broker.js";
import type { WorkerProcessClient, WorkerProcessMessage } from "../../proc/worker-client.js";
import { attachOwner, spawnFromRoot } from "../owner-page-helpers.js";

/** Spawn the `fixture` executable from an adopted page root through the process owner. */
export async function startFixtureChild({
  broker,
  parent,
  messages = [],
}: {
  broker: BrowserProcessBroker;
  parent: WorkerProcessClient;
  messages?: readonly WorkerProcessMessage[];
}) {
  attachOwner(broker, parent);
  const pid = await spawnFromRoot(broker, parent);
  for (const message of messages) await broker.runtimeMessage(message, parent.pid);
  const supervisor = await broker.ready();
  return { pid, supervisor };
}
