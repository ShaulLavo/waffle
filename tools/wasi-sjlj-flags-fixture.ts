/**
 * The exnref setjmp/longjmp flags every C and Rust WASI producer must pass, written out
 * independently of the shared recipe so that dropping one from the recipe fails its tests.
 */
export const expectedSjljCompileFlags = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
] as const;

export const expectedSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const;
