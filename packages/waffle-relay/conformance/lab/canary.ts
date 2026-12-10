// Lab canary: accepts on the listed ports at a public lab address and records every accepted
// socket's local and remote endpoint. Ports 80, 443 and 5432 greet with `canary\n` and close; port
// 8000 answers one HTTP request with a `canary\n` body (the real-client rows). GET
// http://<canary>:8080/accepted returns the record, so a row can prove a dial happened (and where)
// or that a denial dialled nothing.
import { createServer as createHttp } from "node:http";
import { createServer, type Socket } from "node:net";

const GREETING = "canary\n";
const GREETING_PORTS = [80, 443, 5432] as const;
const HTTP_PORT = 8000;
const HEADER_END = "\r\n\r\n";
const RESPONSE =
  `HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${GREETING.length}\r\n` +
  `connection: close\r\n\r\n${GREETING}`;

const accepted: {
  port: number;
  local: { address: string; port: number };
  remote: { address: string; port: number };
  at: number;
}[] = [];

function record(port: number, socket: Socket): void {
  accepted.push({
    port,
    local: { address: socket.localAddress ?? "", port: socket.localPort ?? 0 },
    remote: { address: socket.remoteAddress ?? "", port: socket.remotePort ?? 0 },
    at: Date.now(),
  });
  socket.on("error", () => {});
}

for (const port of GREETING_PORTS) {
  createServer((socket) => {
    record(port, socket);
    socket.end(GREETING);
  }).listen(port, "0.0.0.0");
}

/** Answers once the request head is complete; the body, if any, is ignored. */
createServer((socket) => {
  record(HTTP_PORT, socket);
  let head = "";
  socket.on("data", (chunk: Buffer) => {
    if (head.includes(HEADER_END)) return;
    head += chunk.toString("latin1");
    if (head.includes(HEADER_END)) socket.end(RESPONSE);
  });
}).listen(HTTP_PORT, "0.0.0.0");
createHttp((request, response) => {
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(request.url === "/accepted" ? accepted : { ready: true }));
}).listen(8080, "0.0.0.0", () => console.log(JSON.stringify({ event: "ready" })));
process.on("SIGTERM", () => process.exit(0));
