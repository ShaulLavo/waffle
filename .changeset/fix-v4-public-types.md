---
"@waffle-os/runtime": patch
---

Fix broken type re-exports in `@waffle-os/runtime/preview` (`PreviewRequestOptions`, `PreviewHostDispatcher`, `PreviewHostInput`), restore `"safe"` on `RuntimeOptions["filesystem"]["mode"]` to match `VfsMode`, and include `adapter/`, `preview/`, and `workspaces.ts` in Waffle's TypeScript checks.
