import { pythonSource } from "../../packages/python/scripts/python-source.ts"

export interface Row {
  readonly label: string
  readonly args: string[]
  readonly status: number
  readonly stdout?: string
}

function shell(script: string, stdout: string, status = 0): Row {
  return { label: script, args: ["dash", "-c", script], status, stdout }
}

export const dashRows = [
  shell("echo hello", "hello\n"),
  shell("printf '%03d:%s' 7 word", "007:word"),
  shell("printf '%s,' a b c", "a,b,c,"),
  shell("printf 'a\\000b'", "a\0b"),
  shell("v='a b'; printf '<%s>' \"$v\"", "<a b>"),
  shell("v='a b'; printf '<%s>' $v", "<a><b>"),
  shell("IFS=:; v=a::b; printf '[%s]' $v", "[a][][b]"),
  shell("unset v; echo ${v-default}", "default\n"),
  shell("v=; echo ${v:-empty}", "empty\n"),
  shell("unset v; : ${v:=value}; echo $v", "value\n"),
  shell("v=x; echo ${v:+present}", "present\n"),
  shell("v=a/b/c; echo ${v#*/} ${v##*/}", "b/c c\n"),
  shell("v=a/b/c; echo ${v%/*} ${v%%/*}", "a/b a\n"),
  shell("v='a b c'; echo ${#v}", "5\n"),
  shell("echo $((2+3*4))", "14\n"),
  shell("echo $(((3<<4)|7))", "55\n"),
  shell("i=10; echo $((i+=2)) $i", "12 12\n"),
  shell("echo $((0 ? 1/0 : 23))", "23\n"),
  shell("set -- a b c; shift; echo $# $1 $2", "2 b c\n"),
  shell("set -- 'a b' ''; printf '[%s]' \"$@\"", "[a b][]"),
  shell('set -- a b; IFS=,; echo "$*"', "a,b\n"),
  shell("for x in a b c; do printf %s $x; done", "abc"),
  shell("set -- a b; for x; do echo $x; done", "a\nb\n"),
  shell("i=1; while [ $i -le 64 ]; do i=$((i*2)); done; echo $i", "128\n"),
  shell("i=5; until [ $i = 0 ]; do i=$((i-1)); done; echo $i", "0\n"),
  shell("for i in a b c; do [ $i = b ] && continue; echo $i; done", "a\nc\n"),
  shell("for i in a b; do for j in 1 2; do echo $i$j; break 2; done; done", "a1\n"),
  shell("case abc in a?c) echo yes;; *) false;; esac", "yes\n"),
  shell("case 8 in [!0-9]) false;; 7|8) echo digit;; esac", "digit\n"),
  shell("if false; then :; elif true; then echo ok; fi", "ok\n"),
  shell("false && echo no || echo yes", "yes\n"),
  shell("! true; echo $?", "1\n"),
  shell("test 8 -gt 9", "", 1),
  shell("[ -n '' ] || echo empty", "empty\n"),
  shell("f() { return 17; }; f", "", 17),
  shell("x=a; f() { local x=b; echo $x; }; f; echo $x", "b\na\n"),
  shell("f() { echo $#:$1; }; f x y", "2:x\n"),
  shell("f() { [ $1 = 0 ] || f $(($1-1)); }; f 50; echo done", "done\n"),
  shell("f() { if [ $1 = 0 ]; then return 9; fi; f $(($1-1)); }; f 20", "", 9),
  shell("eval 'v=42'; echo $v", "42\n"),
  shell("set -- -a -b x; while getopts ab: o; do echo $o:$OPTARG; done", "a:\nb:x\n"),
  shell("trap 'echo exiting' EXIT; echo body; exit 8", "body\nexiting\n", 8),
  shell("set -e; false; echo unreachable", "", 1),
  shell('set -u; echo "$missing"', "", 2),
  shell("echo $((1/0))", "", 2),
  shell("if then", "", 2),
  shell("readonly v=1; v=2", "", 2),
  shell("exit 37", "", 37),
]

// The quiet regrtest runner does not print elapsed time. Keep both guest
// streams intact, including any diagnostics emitted by the tests themselves.
const regrtest = `
import sys, unittest
from test.libregrtest.testresult import get_test_runner

suite = unittest.defaultTestLoader.loadTestsFromNames(sys.argv[1:])
result = get_test_runner(sys.stdout, verbosity=0).run(suite)
for case, detail in result.errors + result.failures:
    print(case, detail, file=sys.stderr)
ran = result.testsRun - len(result.skipped)
print("ran", ran, "skipped", len(result.skipped))
sys.exit(0 if ran > 0 and result.wasSuccessful() else 1)
`

function python(module: string, ...cases: string[]): Row {
  const prefix = `test.${module}`
  const names = cases.length ? cases.map((test) => `${prefix}.${test}`) : [prefix]
  return { label: module, args: [pythonSource.argv0, "-c", regrtest].concat(names), status: 0 }
}

export const pythonRows = [
  python("test_grammar"),
  python(
    "test_exceptions",
    "ExceptionTests.test_generator_throw_cleanup_exc_state",
    "ExceptionTests.test_generator_close_cleanup_exc_state",
    "ExceptionTests.test_context_of_exception_in_try_and_finally",
    "ExceptionTests.test_yield_in_nested_try_excepts",
    "ExceptionTests.test_raise_in_generator",
    "ExceptionTests.test_raise_does_not_create_context_chain_cycle",
    "ExceptionTests.test_exception_target_in_nested_scope",
  ),
  python(
    "test_generators",
    "GeneratorTest",
    "ExceptionTest",
    "GeneratorCloseTest",
    "GeneratorThrowTest",
    "GeneratorStackTraceTest",
    "YieldFromTests",
  ),
  python(
    "test_sys",
    "SysModuleTest.test_recursionlimit_recovery",
    "SysModuleTest.test_setrecursionlimit_to_depth",
  ),
  python("test_int", "IntTestCases"),
  python("test_string.test_string", "ModuleTest", "TestTemplate"),
  python("test_yield_from"),
]
