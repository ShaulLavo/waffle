---
"@waffle-os/runtime": patch
---

The interrupt rewriter refuses a `ref.null` heap type or a block type written as a padded LEB33. The binary format encodes abstract heap types, the empty block type and value block types in one byte.
