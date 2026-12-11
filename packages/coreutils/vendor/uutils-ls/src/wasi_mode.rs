// This file is part of the uutils coreutils package.
//
// For the full copyright and license information, please view the LICENSE
// file that was distributed with this source code.

//! File types and modes on WASI. Preview 1 has no FIFO filetype, and std's stable API names only
//! files, directories and symbolic links, so a FIFO, a socket or a device is an unknown type and
//! `Metadata` carries no mode. libc's `stat` reads both from the host and reports them in
//! `st_mode`. rustix has no FIFO or socket `FileType` on WASI, so the mode is classified with
//! uucore's portable `S_IF*` constants.

use std::fs::Metadata;

use uucore::fs::mode::S_IFMT;
use uucore::fs::{display_permissions, display_permissions_unix};

use crate::PathData;

/// The `st_mode` libc's `stat` reports for `path`, following a final link when ls dereferences it.
fn mode(path: &PathData) -> Option<u32> {
    let stat = if path.must_dereference {
        rustix::fs::stat(path.path())
    } else {
        rustix::fs::lstat(path.path())
    };
    stat.ok().map(|stat| stat.st_mode)
}

/// The `S_IF*` type of an entry std reports as neither a file, a directory nor a symbolic link.
pub(crate) fn special_type(path: &PathData) -> Option<u32> {
    mode(path).map(|mode| mode & S_IFMT)
}

/// The long-format type and permission string, from `st_mode` when libc can stat the entry.
pub(crate) fn permissions(path: &PathData, metadata: &Metadata) -> String {
    mode(path).map_or_else(
        || display_permissions(metadata, true),
        |mode| display_permissions_unix(mode, true),
    )
}
