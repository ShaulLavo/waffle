# Host the Waffle relay

Download the Linux x86-64 or AArch64 musl archive and its SHA-256 file from the matching
[`@waffle-os/relay` release](https://github.com/waffle-computer/kernel/releases). Verify the archive with
`sha256sum -c` before extracting it. The archive contains the `waffle-relay` executable and its
dependency license inventory. For container hosting, pin the released image by digest.

## Configure the server

Save the operator configuration as JSON and point `waffle-relay serve --config` at it.

```json
{
  "listen": { "host": "127.0.0.1", "port": 8787 },
  "allowedOrigins": ["https://app.example"],
  "tcp": {
    "tokenSecretFile": "/etc/waffle-relay/token-secret",
    "destinations": [{ "host": "db.example", "port": 5432 }]
  }
}
```

Use an owner-owned regular file with mode 0600 for the signing secret. A protected
`WAFFLE_RELAY_TOKEN_SECRET` environment binding can supply it instead. Mint short-lived tokens in
the authenticated app, scoped to the user's allowed destinations. To enable the server's optional
issuer, configure `tcp.issuer` with `credentialFile`, `ttlSeconds`, an exact destination list and,
for UDP, an exact `udp` list.
Use a separate credential, supplied by the file or by `WAFFLE_RELAY_ISSUER_CREDENTIAL`, and put
`/v1/tcp/token` behind the app's authenticated boundary.

Mark a destination `"udp": true` to grant UDP to it as well as TCP. Guests resolve names through
`POST /v1/dns`, which by default answers only the destinations' hostnames. Add
`"dns": { "public": true }` at the top level to answer any public name; tokens can still narrow it.
Enable it only when the resolver serves the public DNS view. Single-label, reserved and
private-network names stay limited to the destinations you list.
The route asks the system resolver, or the `tcp.resolver.nameservers` list when it is set.

Put the HTTP listener behind an HTTPS proxy that preserves Origin and WebSocket upgrades on
`/v1/tcp` and `/v1/udp`. To
enable WebTransport, configure `tcp.webtransport` and publish its UDP listener separately.

```json
{
  "bind": { "host": "0.0.0.0", "port": 4433 },
  "advertisedUrl": "https://relay.example:4433/v1/tcp/wt",
  "certificate": "rotating-hash"
}
```

`bind` describes the address inside the relay host or container. `advertisedUrl` describes the
public UDP authority as the browser sees it. See the [configuration reference](reference.md#native-server)
for certificate files, resolver selection and diagnostics.

## Supervise and verify

To run the server under systemd, install the verified executable at `/usr/local/bin/waffle-relay`,
save the config at `/etc/waffle-relay/relay.json`, and create a `waffle-relay` account that owns
the config and its protected secret files. The [systemd unit](waffle-relay.service) runs the
server as that account and gives it time to drain live streams on stop. Keep protected files
outside the executable's directory, and put the service behind an authenticated HTTPS route.

Check `/healthz`, `/readyz`, rejection without a token and an authenticated exchange against an
allowed target through the actual route. If WebTransport is enabled, also verify discovery and
an exchange from a browser over the advertised UDP address. Check shutdown with live streams
and capture the running digest or version directory and config before any switch. To roll back,
restore the recorded image or binary with its config and repeat the health and traffic checks.

## Local development and checks

```sh
server=$(bun run --cwd packages/waffle-relay server:build)
"$server" serve --dev --port 0 --destination db.example,5432,127.0.0.1,5432
```

Development mode binds loopback, accepts explicit loopback overrides, and prints a short-lived
token to stderr. Keep this output local. `bun run relay:check` checks the client build, types,
tests and packed exports, including clean npm and Bun installs. The
[conformance suite](https://github.com/waffle-computer/kernel/blob/main/packages/waffle-relay/conformance/README.md) checks the running server.

## Publish the server image

Dispatch `relay-image.yml` on main in `waffle-computer/kernel`. The workflow builds the Linux x86-64
musl image, runs WebSocket and forced WebTransport smoke rows, and publishes the tested OCI archive
to `ghcr.io/waffle-computer/waffle-relay`. Use the attested digest from the workflow receipt. Mount the
config at `/etc/waffle-relay/relay.json` and supply the protected signing secret binding.
