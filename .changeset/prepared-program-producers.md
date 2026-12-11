---
"@waffle-os/runtime": patch
---

`stageProgram` takes an optional `prepare` step that runs on the stripped program and is recorded as the derivation's last operation, and `validateProgramDerivation` takes the same step to check it. A program definition's `prepared` receipt is copied and frozen when the program is registered, so later changes to the caller's object do not reach the loader; a receipt that is not plain data is a `TypeError` at registration.
