// The early Programs typecheck runs before staging. Each generated receipt has its own
// module specifier. The prepared project checks the actual modules without this declaration.
declare module "#prepared/*" {
  export const prepared: import("@waffle-os/runtime/programs").PreparedReceipt
}
