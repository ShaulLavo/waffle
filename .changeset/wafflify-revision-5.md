---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 5. An earlier receipt fails with `ENOEXEC`. Rebuild the program with this revision of `wafflify process --receipt`.

- Small fork-path functions get a compact capture form, which V8 can inline. Split, outlined and compact bodies are sized with exactly what interrupt instrumentation adds to them. Compact bodies always meet their limit. Split and outlined bodies meet theirs unless the outliner can't cut them, and `functionsOverTarget` counts those.
- Flat bodies whose frames hold hundreds of values are cut under the outline limit by grouping the regions whose call stubs would otherwise fill it.
- When no outline meets the requested limit, Wafflify favors fewer bodies over JavaScriptCore's optimizing cutoff. Ties favor fewer total body bytes, then a smaller largest body.
- Each region accounts for the values it returns on every distinct exit and on fallthrough. If a smaller custom target leaves no viable cut and a body still violates the optimizing cutoff, Wafflify can use one remaining attempt at the default outline budget. It still reports misses against the requested target.
