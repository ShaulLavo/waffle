---
"@waffle-os/relay": patch
"@waffle-os/runtime": patch
---

UDP through the relay honors IPv4's smaller payload limit. The relay client refuses a datagram of more than 65,507 bytes to an IPv4 or IPv4-mapped peer with `EACCES` before framing it, and the native relay closes an association whose frame carries one with 1008, before rate limits or admission, instead of failing its `sendto` and dropping it. Guest `sendto` already returns `EMSGSIZE` for such a datagram; real C programs now check both boundaries through the relay and on the loopback.
