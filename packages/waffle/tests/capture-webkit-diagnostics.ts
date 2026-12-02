import { format } from "node:util";

type DebugLog = (this: { namespace?: string } | undefined, ...args: unknown[]) => void;
type PlaywrightDebug = {
  enable(namespaces: string): void;
  namespaces: string;
  log: DebugLog;
};
const browserPrefix = "pw:browser ";
const colorReset = "\x1b[0m";
const nativeOutput = /^\[pid=\d+\]\[(?:out|err)\] /;
const nativeOutputLimit = 64 * 1024;
const nativeOutputTruncated = `pw:browser native stdout/stderr truncated (limit ${nativeOutputLimit} bytes)`;

function isNativeOutput(line: string): boolean {
  const index = line.indexOf(browserPrefix);
  if (index === -1) return false;
  const start = index + browserPrefix.length;
  return nativeOutput.test(
    line.slice(start + (line.startsWith(colorReset, start) ? colorReset.length : 0)),
  );
}

export function captureWebKitDiagnostics(): () => void {
  // Playwright's bundled debug instance supplies the namespace as the log receiver.
  const { debug }: { debug: PlaywrightDebug } = require("playwright-core/lib/utilsBundle");
  const { namespaces, log } = debug;
  debug.enable(namespaces ? `${namespaces},pw:browser` : "pw:browser");
  let bytes = 0;
  let truncated = false;
  debug.log = function (...args) {
    const first = args[0];
    if (this?.namespace !== "pw:browser" || typeof first !== "string" || !isNativeOutput(first)) {
      log.apply(this, args);
      return;
    }
    if (truncated) return;
    const line = `${format(...args)}\n`;
    bytes += Buffer.byteLength(line);
    if (bytes <= nativeOutputLimit) process.stderr.write(line);
    else {
      truncated = true;
      process.stderr.write(`${nativeOutputTruncated}\n`);
    }
  };
  return () => {
    debug.log = log;
    debug.enable(namespaces ?? "");
  };
}
