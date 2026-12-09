// Preview transport between the service worker and pages hosting a server.
import { HttpMethod } from "./net/net-constants.js";

const PREVIEW_FRAMING_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
]);
const BODYLESS_PREVIEW_STATUSES = new Set([101, 103, 204, 205, 304]);

export function isPreviewFramingHeader(name: string): boolean {
  return PREVIEW_FRAMING_HEADERS.has(name.toLowerCase());
}

export function isBodylessPreviewResponse(method: string, status: number): boolean {
  return method === HttpMethod.Head || BODYLESS_PREVIEW_STATUSES.has(status);
}

/** The `type` of each frame on a preview exchange, shared by the page, the service worker and the host relay. */
export const PreviewFrame = {
  Pull: "pull",
  Accepted: "accepted",
  None: "none",
  Head: "head",
  Data: "data",
  End: "end",
  Error: "error",
  Ping: "ping",
  Pong: "pong",
} as const;

export interface PreviewAsk {
  type: "preview-request";
  port: number;
  method: string;
  target: string;
  headers: [string, string][];
  body: ArrayBuffer | null;
}

export type PreviewReply =
  | { type: typeof PreviewFrame.None }
  | { type: typeof PreviewFrame.Accepted }
  | {
      type: typeof PreviewFrame.Head;
      status: number;
      statusText: string;
      headers: [string, string][];
    }
  | { type: typeof PreviewFrame.Data; chunk: Uint8Array }
  | { type: typeof PreviewFrame.Ping }
  | { type: typeof PreviewFrame.Pong }
  | { type: typeof PreviewFrame.End }
  | { type: typeof PreviewFrame.Error; message: string };

type PreviewSocketAsk = { type: "preview-socket-probe" | "preview-socket"; port: number };
export type PreviewMessage = PreviewAsk | PreviewSocketAsk;
