// Reactor negative control: linked against Waffle's patched wasi-libc sysroot
// with -mexec-model=reactor (crt1-reactor.o). Must not import runtime_proc.cwd.
__attribute__((export_name("reactor_ping")))
int reactor_ping(void) {
  return 42;
}
