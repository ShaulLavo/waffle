---
"@waffle-os/runtime": patch
---

Fix guest Workers that Firefox never finished terminating when a process ended right after start, for example on Ctrl+C. The broker now terminates a guest Worker that has not claimed its bootstrap before it closes the other end of any port the guest was given (filesystem lane, notification relay, network, graphics). A shared claim word decides by one compare-and-swap whether the Worker starts or is retired. Every reader of the bootstrap's process transport, filesystem connection or outcome claims it first, so custom workers claim automatically and a running guest is never terminated early. Revoking a reaped filesystem identity no longer undoes the reap, so stopping a crashed guest that left a filesystem section open no longer hangs. Firefox otherwise leaves a Worker that handles a port whose peer already closed waiting forever to entangle. Revoking a Preview 1 network now stops serving requests, and its port closes when the launch is disposed.
