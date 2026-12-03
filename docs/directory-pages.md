# Directory pages

WASI `fd_readdir` calls `FileSystem.readdirPage(handle, cookie, byteLength)` and copies the
returned Preview 1 dirent records into guest memory. Host callers that want every entry use
`readdir`.

## Records and bounds

The result holds at most `byteLength` bytes. When the next record does not fit, the page ends
with a partial header or name, as Preview 1 expects. The guest resumes from the cookie of the
last complete record. A byte limit of zero returns an empty page.

Cookie 0 starts at the beginning. Cookies 1 and 2 are `.` and `..`. The entry at position `n`
of the directory listing has cookie `n + 3`. A cookie past the last entry returns an empty page.

## How the adapter reads a directory

`VfsWasiFileSystem` in `packages/waffle/vfs/wasi/adapter.ts` reads the whole directory from the
kernel in batches of 256 names, each batch continuing after the last name it received. It then
encodes the requested page from that list. The list is cached per descriptor while the lane's
namespace epoch stays unchanged, so paging through an unchanged directory reads it from the
kernel once. Any namespace change invalidates the cache.

Cookies are positions in the current listing, not stable entry identities, and they do not
survive a reload. If entries are added or removed between two calls, the next page can skip or
repeat an entry. `fd_readdir` requires the descriptor's `fd_readdir` right and returns `ENOTDIR`
for a descriptor that is not a directory.
