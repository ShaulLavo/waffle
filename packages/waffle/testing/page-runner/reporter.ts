import { OrderedReporter } from "./ordered-reporter.js";
import { record, type Body } from "./protocol.js";
export type { Observation } from "./ordered-reporter.js";
export class Reporter extends OrderedReporter<Body> {
  constructor(
    run: string,
    post?: (input: string, init: RequestInit) => Promise<Response>,
    retryMs?: number,
  ) {
    super(run, post, retryMs, {}, hostHeartbeatMs());
    window.__pageRunner = this.observation;
  }
  async readyForRetirement(): Promise<void> {
    const url = `/retire?run=${encodeURIComponent(this.run)}&doc=${encodeURIComponent(this.observation.doc)}`;
    while (!this.observation.retired) {
      this.signal.throwIfAborted();
      const command = await this.control(url);
      this.signal.throwIfAborted();
      if (command.kind === "live" && command.retire) {
        await this.stop();
        this.signal.throwIfAborted();
        await this.send({ kind: "retire-ready" });
        return;
      }
      await new Promise((resolve) => this.clock.timeout(resolve, 50));
    }
  }
}
/** The suite host serializes its heartbeat budget into the document it serves. */
function hostHeartbeatMs(): number | undefined {
  const configuration: unknown = Reflect.get(window, "__suiteConfiguration");
  const configured = record(configuration) ? configuration.heartbeatMs : undefined;
  return typeof configured === "number" ? configured : undefined;
}
