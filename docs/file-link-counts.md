# File link counts

`FileStat.nlink` counts directory names that refer to a node. Opening a descriptor
does not add a link. A regular file with two names reports 2. After both names are
removed, an open descriptor reports 0 and can still read the file until close.
WASI path stat and descriptor stat expose this count.

Moving a name leaves its node's count unchanged. Replacing a name removes one
link from the displaced node. Diskfs stores the count in each inode record, so it
survives a reload.

Directories follow the Unix convention: a new directory has 2 links, its own name and
its `.` entry, and each child directory adds one for its `..` entry. The root starts
at 2.
