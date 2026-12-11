# Waffle relay

The Waffle relay lets browser guests open authenticated outbound TCP streams and UDP associations. The page supplies the connector and holds the relay token. The release server checks the page origin, token scope and destination policy before dialing.

```sh
npm install @waffle-os/relay
```

```ts
import { createRelayConnect } from "@waffle-os/relay";

const relay = createRelayConnect({
  endpoint: "https://relay.example/",
  getToken: () => requestScopedToken(),
});
const network = await runtime.network();
const helper = network.createHelper({ ring, fetch: appFetch, connect: relay.connect });
```

Install the server from the [GitHub releases](https://github.com/waffle-computer/kernel/releases) or use the published OCI image. The server carries TCP over WebSocket and optionally WebTransport, and UDP over WebSocket.

- [Client and server reference](docs/reference.md)
- [Install and host the server](docs/hosting.md)
