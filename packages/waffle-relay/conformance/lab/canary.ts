// Lab canary: accepts on the listed ports at a public lab address and records every accepted
// socket's local and remote endpoint. GET http://<canary>:8080/accepted returns the record, so a
// row can prove a dial happened (and where) or that a denial dialled nothing.
import { createServer as createHttp } from "node:http";
import { createServer } from "node:net";

const accepted: {
  port: number;
  local: { address: string; port: number };
  remote: { address: string; port: number };
  at: number;
}[] = [];
for (const port of [80, 443, 5432]) {
  createServer((socket) => {
    accepted.push({
      port,
      local: { address: socket.localAddress ?? "", port: socket.localPort ?? 0 },
      remote: { address: socket.remoteAddress ?? "", port: socket.remotePort ?? 0 },
      at: Date.now(),
    });
    socket.on("error", () => {});
    socket.end("canary\n");
  }).listen(port, "0.0.0.0");
}
createHttp((request, response) => {
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(request.url === "/accepted" ? accepted : { ready: true }));
}).listen(8080, "0.0.0.0", () => console.log(JSON.stringify({ event: "ready" })));
process.on("SIGTERM", () => process.exit(0));
