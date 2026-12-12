import { defineProgramPackage, type PreparedReceipt } from "@waffle-os/runtime/programs"
import { prepared as env } from "#prepared/env"
import { prepared as clear } from "#prepared/clear"
import { prepared as cat } from "#prepared/cat"
import { prepared as cut } from "#prepared/cut"
import { prepared as tr } from "#prepared/tr"
import { prepared as head } from "#prepared/head"
import { prepared as nl } from "#prepared/nl"
import { prepared as which } from "#prepared/which"
import { prepared as ls } from "#prepared/ls"
import { prepared as mkdir } from "#prepared/mkdir"
import { prepared as seq } from "#prepared/seq"
import { prepared as sort } from "#prepared/sort"
import { prepared as tail } from "#prepared/tail"
import { prepared as uniq } from "#prepared/uniq"
import { prepared as wc } from "#prepared/wc"
import { prepared as touch } from "#prepared/touch"
import { prepared as rm } from "#prepared/rm"
import { prepared as cp } from "#prepared/cp"
import { prepared as mv } from "#prepared/mv"
import { prepared as echo } from "#prepared/echo"
import { prepared as date } from "#prepared/date"
import { prepared as dd } from "#prepared/dd"
import { prepared as b2sum } from "#prepared/b2sum"
import { prepared as cksum } from "#prepared/cksum"
import { prepared as md5sum } from "#prepared/md5sum"
import { prepared as sha1sum } from "#prepared/sha1sum"
import { prepared as sha224sum } from "#prepared/sha224sum"
import { prepared as sha256sum } from "#prepared/sha256sum"
import { prepared as sha384sum } from "#prepared/sha384sum"
import { prepared as sha512sum } from "#prepared/sha512sum"
import { prepared as sum } from "#prepared/sum"

const names = [
  "env",
  "clear",
  "cat",
  "cut",
  "tr",
  "head",
  "nl",
  "which",
  "ls",
  "mkdir",
  "seq",
  "sort",
  "tail",
  "uniq",
  "wc",
  "touch",
  "rm",
  "cp",
  "mv",
  "echo",
  "date",
  "dd",
  "b2sum",
  "cksum",
  "md5sum",
  "sha1sum",
  "sha224sum",
  "sha256sum",
  "sha384sum",
  "sha512sum",
  "sum",
] as const

// Each program's receipt from staging; `dist/<name>-prepared.ts` is generated beside its Wasm.
const prepared: Readonly<Record<(typeof names)[number], PreparedReceipt>> = {
  env,
  clear,
  cat,
  cut,
  tr,
  head,
  nl,
  which,
  ls,
  mkdir,
  seq,
  sort,
  tail,
  uniq,
  wc,
  touch,
  rm,
  cp,
  mv,
  echo,
  date,
  dd,
  b2sum,
  cksum,
  md5sum,
  sha1sum,
  sha224sum,
  sha256sum,
  sha384sum,
  sha512sum,
  sum,
}

export const coreutils = defineProgramPackage({
  name: "coreutils",
  programs: names.map((name) => ({
    path: `/usr/bin/${name}`,
    aliases: [`/bin/${name}`],
    wasm: new URL(`../dist/${name}.wasm`, import.meta.url),
    prepared: prepared[name],
  })),
})

export const coreutilsPrograms = coreutils.programs
