/**
 * A browser runner's loopback server port: the port named by `variable` when it is set,
 * otherwise 0, so the system picks a free one and concurrent runs never collide.
 */
export function runnerPort(variable: string): number {
  const value = process.env[variable] ?? "0";
  if (!/^\d+$/.test(value) || Number(value) > 65_535)
    throw new Error(`${variable} must be a port number from 0 to 65535`);
  return Number(value);
}
