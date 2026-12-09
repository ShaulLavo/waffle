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

export interface PreviewAsk {
  type: "preview-request";
  port: number;
  method: string;
  target: string;
  headers: [string, string][];
  body: ArrayBuffer | null;
}

export type PreviewReply =
  | { type: "none" }
  | { type: "accepted" }
  | { type: "head"; status: number; statusText: string; headers: [string, string][] }
  | { type: "data"; chunk: Uint8Array }
  | { type: "ping" }
  | { type: "pong" }
  | { type: "end" }
  | { type: "error"; message: string };

type PreviewSocketAsk = { type: "preview-socket-probe" | "preview-socket"; port: number };
export type PreviewMessage = PreviewAsk | PreviewSocketAsk;
