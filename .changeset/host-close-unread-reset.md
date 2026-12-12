---
"@waffle-os/runtime": patch
---

Closing a loopback TCP socket with unread data now resets the peer, including when a Preview 1 guest exits or discards bytes after read shutdown. Closing a listener resets unaccepted connections even when no data arrived. A failed accept returns `NOMEM` if the guest runs out of control memory and leaves the connection queued.

A reset reaches the peer once, even when a write encounters it before the receive queue does. A partial read or write still returns its byte count. A preview request now fails when its server resets the connection, including while the consumer holds body credit.
