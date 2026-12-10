import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
import type { KernelEventSink, KernelWorkerNotification } from "./protocol.js";

/**
 * Ask the page for one answer: post `message`, built around a reply port of its own, and resolve
 * with what the page answers there. Resolves `undefined` at once when no page listens.
 */
export function askPage<T>(
  emit: KernelEventSink | undefined,
  active: boolean,
  message: (reply: MessagePort) => KernelWorkerNotification,
): Promise<T | undefined> {
  if (!emit || !active) return Promise.resolve(undefined);
  const channel = new MessageChannelConstructor();
  return new Promise((resolve) => {
    channel.port1.onmessage = ({ data }: MessageEvent<T | undefined>) => {
      channel.port1.close();
      resolve(data);
    };
    emit(message(channel.port2), [channel.port2]);
  });
}
