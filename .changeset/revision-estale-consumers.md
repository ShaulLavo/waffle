---
"@waffle-os/runtime": patch
---

Reading a file's captured revision can now fail with `ESTALE` when the filesystem cannot keep the captured bytes after the file changes. Every reader of revisions handles that case:

- Exec looks the program up and captures it once more, and fails the spawn with `ESTALE` if the second read is stale too.
- Rooted `readFile` captures once more.
- A conditional write whose expected content reads stale fails with `EAGAIN`, as for any mismatch.
- Archive export fails with `ESTALE`.
- `RevisionReader.read` returns `ESTALE`, and its documentation says so.

Concurrent execs of one revision whose version does not prove its bytes now share one read and one load reservation, as reusable revisions already did; the result still never enters the revision index.
