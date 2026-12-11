---
"@waffle-os/runtime": patch
---

Reading a file's captured revision can now fail with `ESTALE` when the filesystem cannot keep the captured bytes after the file changes. Every reader of revisions handles that case:

- Exec looks the program up and captures it once more, and fails the spawn with `ESTALE` if the second read is stale too.
- Rooted `readFile` captures once more.
- A conditional write whose expected content reads stale fails with `EAGAIN`, as for any mismatch.
- Archive export fails with `ESTALE`.
- `matchFileContent`, which `installPrograms` uses to adopt files, treats expected bytes that read stale as no match.
- `RevisionReader.read` returns `ESTALE`, and its documentation says so.
- A guest `read` or `pread` never fails `ESTALE`, as a local read never does. Before it has delivered a byte, it captures the file once more; after, it returns a short read. A second stale read in a row before any byte fails with `EIO`.
- A guest's fused `readFile` reads its first chunk before it sends anything. If that open or read fails `ESTALE` (a stale revision, or a fallback snapshot of a file that changed while it was taken), the file is opened once more, and a second failure in a row is `EIO`. A stale read after the first frame fails the whole read with `EIO`, never returning part of the file.

Concurrent execs of one revision whose version does not prove its bytes now share one read and one load reservation, as reusable revisions already did; the result still never enters the revision index.
