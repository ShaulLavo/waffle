import { forwardBrowserLog } from "../testing/webkit-diagnostics.js";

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
  let bytes = 0;
  let truncated = false;
  return forwardBrowserLog((formatted) => {
    const line = `${formatted}\n`;
    if (!isNativeOutput(formatted)) {
      process.stderr.write(line);
      return;
    }
    if (truncated) return;
    bytes += Buffer.byteLength(line);
    if (bytes <= nativeOutputLimit) process.stderr.write(line);
    else {
      truncated = true;
      process.stderr.write(`${nativeOutputTruncated}\n`);
    }
  });
}
