/** Subprocess helpers over Bun.spawnSync. */

export type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean; missing: boolean };

const decoder = new TextDecoder("utf-8");

/** ``input``: text fed to the command's stdin. */
export function run(cmd: string[], opts: { timeoutMs?: number; stdin?: "inherit" | "ignore"; input?: string } = {}): RunResult {
  try {
    const r = Bun.spawnSync(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts.input === undefined ? (opts.stdin ?? "ignore") : new TextEncoder().encode(opts.input),
      timeout: opts.timeoutMs,
      killSignal: "SIGKILL",
    });
    return {
      code: r.exitCode ?? -1,
      stdout: decoder.decode(r.stdout ?? new Uint8Array()),
      stderr: decoder.decode(r.stderr ?? new Uint8Array()),
      timedOut: Boolean(r.exitedDueToTimeout),
      missing: false,
    };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || /ENOENT|not found/i.test(String(e))) {
      return { code: -1, stdout: "", stderr: String(e), timedOut: false, missing: true };
    }
    throw e;
  }
}

/** Run with the terminal attached; returns the exit code. */
export function runInteractive(cmd: string[]): number {
  return Bun.spawnSync(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exitCode ?? -1;
}

export function which(name: string): string | null {
  return Bun.which(name);
}
