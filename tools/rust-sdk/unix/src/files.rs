use same_file::{Handle, is_same_file};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::{self, File, FileTimes, Permissions};
use std::io::{self, ErrorKind};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirEntryExt, FileTypeExt, MetadataExt, PermissionsExt, mkfifo, symlink};
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};
use walkdir::WalkDir;

const TREE: &str = "tree";
const ENOENT: i32 = 44;
const FILES: usize = 300;
const VALUE: &[u8] = b"same contents";

pub fn check() -> io::Result<()> {
    fs::create_dir(TREE)?;
    let first_free = File::open(TREE)?.as_raw_fd();
    identity()?;
    names()?;
    cycle()?;
    assert_eq!(File::open(TREE)?.as_raw_fd(), first_free);
    fs::remove_dir_all(TREE)?;
    let missing = fs::metadata(TREE).unwrap_err();
    assert_eq!(missing.kind(), ErrorKind::NotFound);
    assert_eq!(missing.raw_os_error(), Some(ENOENT));
    Ok(())
}

fn identity() -> io::Result<()> {
    let original = "tree/original";
    let link = "tree/link";
    let renamed = "tree/renamed";
    let copy = "tree/copy";
    fs::write(original, VALUE)?;
    fs::set_permissions(original, Permissions::from_mode(0o751))?;
    let file = File::open(original)?;
    let clone = file.try_clone()?;
    assert_ne!(file.as_raw_fd(), clone.as_raw_fd());
    let handle = Handle::from_file(clone)?;
    fs::hard_link(original, link)?;
    fs::rename(original, renamed)?;
    fs::copy(renamed, copy)?;
    assert!(is_same_file(renamed, link)?);
    assert!(!is_same_file(copy, link)?);
    assert_eq!(handle, Handle::from_path(renamed)?);
    assert_ne!(handle, Handle::from_path(copy)?);
    assert_eq!(fs::read(copy)?, VALUE);
    times(&file)?;
    let meta = file.metadata()?;
    assert_eq!((meta.dev(), meta.ino()), (handle.dev(), handle.ino()));
    assert_eq!(meta.nlink(), 2);
    assert_eq!(meta.mode() & 0o777, 0o751);
    assert_eq!(meta.size(), VALUE.len() as u64);
    assert_eq!(meta.created().unwrap_err().kind(), ErrorKind::Unsupported);
    assert_eq!(meta.modified()?, fs::metadata(link)?.modified()?);
    Ok(())
}

fn times(file: &File) -> io::Result<()> {
    let atime = Duration::new(2_200_000_001, 456_789_012);
    let mtime = Duration::new(2_300_000_002, 123_456_789);
    file.set_times(
        FileTimes::new()
            .set_accessed(UNIX_EPOCH + atime)
            .set_modified(UNIX_EPOCH + mtime),
    )?;
    let meta = file.metadata()?;
    assert_eq!(meta.accessed()?, UNIX_EPOCH + atime);
    assert_eq!(meta.modified()?, UNIX_EPOCH + mtime);
    assert_eq!(meta.atime(), atime.as_secs() as i64);
    assert_eq!(meta.atime_nsec(), atime.subsec_nanos() as i64);
    assert_eq!(meta.mtime(), mtime.as_secs() as i64);
    assert_eq!(meta.mtime_nsec(), mtime.subsec_nanos() as i64);
    Ok(())
}

fn names() -> io::Result<()> {
    let directory = Path::new("tree/names");
    fs::create_dir(directory)?;
    let raw = OsStr::from_bytes(b"raw-\xff");
    fs::write(directory.join(raw), b"bytes")?;
    let mut expected = HashSet::from([raw.to_owned()]);
    for n in 0..FILES {
        let name = format!("entry-{n:04}-across-directory-buffers");
        File::create(directory.join(&name))?;
        expected.insert(name.into());
    }
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        assert_eq!(entry.ino(), entry.metadata()?.ino());
    }
    for result in WalkDir::new(directory).min_depth(1) {
        let entry = result?;
        assert!(entry.file_type().is_file());
        assert!(expected.remove(entry.file_name()));
    }
    assert!(expected.is_empty());
    assert_eq!(fs::read(directory.join(raw))?, b"bytes");
    let target = Path::new("names").join(raw);
    symlink(&target, "tree/raw-link")?;
    assert_eq!(fs::read_link("tree/raw-link")?, target);
    assert_eq!(fs::read("tree/raw-link")?, b"bytes");
    Ok(())
}

fn cycle() -> io::Result<()> {
    let directory = Path::new("tree/loop");
    fs::create_dir(directory)?;
    let link = directory.join("self");
    symlink(".", &link)?;
    assert_eq!(fs::read_link(&link)?, Path::new("."));
    assert!(fs::symlink_metadata(&link)?.is_symlink());
    assert!(fs::metadata(&link)?.is_dir());
    let mut entries = WalkDir::new(directory).follow_links(true).into_iter();
    assert_eq!(entries.next().unwrap()?.path(), directory);
    let error = entries.next().unwrap().unwrap_err();
    assert_eq!(error.path(), Some(link.as_path()));
    assert_eq!(error.loop_ancestor(), Some(directory));
    assert!(entries.next().is_none());
    mkfifo("tree/fifo", Permissions::from_mode(0o600))?;
    assert!(fs::metadata("tree/fifo")?.file_type().is_fifo());
    Ok(())
}
