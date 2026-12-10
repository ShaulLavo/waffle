import { ProcessOwnerService } from "../../proc/owner/service.ts";
import { TTY_OWNER_ECHO, type TtyOwnerMessage } from "./tty-lane-transport.ts";

declare const self: Worker;

// The process owner on a thread of its own, so lanes on the test's thread and in other Workers
// can block on their owner requests. An echo returns once every earlier message was handled.
const service = new ProcessOwnerService({ postMessage: (message) => self.postMessage(message) });
self.onmessage = ({ data }: MessageEvent<TtyOwnerMessage>) => {
  if (data.type === TTY_OWNER_ECHO) self.postMessage(data);
  else service.handle(data);
};
