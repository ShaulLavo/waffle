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
use std::path::Path;

use lscolors::Indicator;
use uucore::fs::mode::{S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFMT, S_IFREG, S_IFSOCK};
use uucore::fs::{display_permissions, display_permissions_unix};

use crate::PathData;
use crate::colors::mode::{
    EXECUTABLE, OTHER_WRITABLE, SETGID, SETUID, STICKY, STICKY_OTHER_WRITABLE,
};

/// The `st_mode` libc's `stat` reports for `path`, following a final link when `follow` is set.
pub(crate) fn stat_mode(path: &Path, follow: bool) -> Option<u32> {
    let stat = if follow {
        rustix::fs::stat(path)
    } else {
        rustix::fs::lstat(path)
    };
    stat.ok().map(|stat| stat.st_mode)
}

/// The entry's `st_mode`, following a final link when ls dereferences it. Each entry stats once.
pub(crate) fn mode(path: &PathData) -> Option<u32> {
    *path
        .wasi_mode
        .get_or_init(|| stat_mode(path.path(), path.must_dereference))
}

/// The `-F` indicator GNU ls appends for `mode`: a socket, a FIFO or an executable regular file.
pub(crate) fn classify(mode: u32) -> Option<char> {
    match mode & S_IFMT {
        S_IFSOCK => Some('='),
        S_IFIFO => Some('|'),
        S_IFREG if mode & EXECUTABLE != 0 => Some('*'),
        _ => None,
    }
}

/// The `LS_COLORS` indicator GNU ls picks from `mode` where lscolors, which has no mode on WASI,
/// cannot: a FIFO, a socket or a device, and the first of the setuid, setgid and executable
/// regular file or the sticky and other-writable directory indicators that `styled` accepts.
/// `None` leaves the entry to lscolors.
pub(crate) fn indicator(mode: u32, styled: impl Fn(Indicator) -> bool) -> Option<Indicator> {
    let candidates = match mode & S_IFMT {
        S_IFIFO => return Some(Indicator::FIFO),
        S_IFSOCK => return Some(Indicator::Socket),
        S_IFBLK => return Some(Indicator::BlockDevice),
        S_IFCHR => return Some(Indicator::CharacterDevice),
        S_IFREG => [
            (Indicator::Setuid, mode & SETUID != 0),
            (Indicator::Setgid, mode & SETGID != 0),
            (Indicator::ExecutableFile, mode & EXECUTABLE != 0),
        ],
        S_IFDIR => [
            (
                Indicator::StickyAndOtherWritable,
                mode & STICKY_OTHER_WRITABLE == STICKY_OTHER_WRITABLE,
            ),
            (Indicator::OtherWritable, mode & OTHER_WRITABLE != 0),
            (Indicator::Sticky, mode & STICKY != 0),
        ],
        _ => return None,
    };
    candidates
        .into_iter()
        .find(|&(indicator, set)| set && styled(indicator))
        .map(|(indicator, _)| indicator)
}

/// The long-format type and permission string, from `st_mode` when libc can stat the entry.
pub(crate) fn permissions(path: &PathData, metadata: &Metadata) -> String {
    mode(path).map_or_else(
        || display_permissions(metadata, true),
        |mode| display_permissions_unix(mode, true),
    )
}
