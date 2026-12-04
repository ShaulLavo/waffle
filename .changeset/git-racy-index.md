---
"@waffle-os/git": patch
---

Git commands no longer re-read the whole index for every file they check during the second after the index was written. Waffle now decides whether an index entry is racily clean by native Git's rule: it rehashes an entry whose recorded modification time is not older than the index file itself, instead of any file changed in the last second, which included the index. `status` right after `add` of 2,000 files drops from about 1.1 s to about 0.1 s, and `checkout` right after another command no longer slows down with the number of files it changes. An edit made in the same timestamp tick as the index write stays modified after a later command rewrites the index. A conflicted file whose content matches one side of the merge now stays `UU` in `status` instead of showing as staged. A file truncated to nothing in that tick stays modified too, and `stash push` resets a racily dirty file it saved instead of leaving the edit behind.
