/**
 * A browser runner's loopback server port: the port named by `variable` when it is set,
 * otherwise 0, so the system picks a free one and concurrent runs never collide.
 */
export function runnerPort(variable: string): number {
  return portArgument(process.env[variable] ?? "0", variable);
}

/**
 * An explicit port: 0 for a free one the system picks, or a decimal port up to 65535. A
 * missing, empty or blank value is refused rather than read as 0.
 */
export function portArgument(value: string | undefined, name: string): number {
  if (value === undefined || !/^\d+$/.test(value) || Number(value) > 65_535)
    throw new Error(`${name} must be a port number from 0 to 65535`);
  return Number(value);
}
