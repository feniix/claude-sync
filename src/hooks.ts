/**
 * Seams for tests: detecting Claude Code, the clock, case folding, an
 * observer for the files a cached pull stages, and the prompt history lock wait.
 */

import { closeSync, existsSync, openSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { run } from "./proc.ts";

/** Best-effort check for a running `claude` CLI process. ps, not pgrep:
 * pgrep sees no processes at all inside some macOS sandboxes. */
export function claudeRunning(): boolean {
  const r = run(["ps", "-axo", "args="]);
  if (r.missing || r.code !== 0) return false;
  return isClaudeProcess(r.stdout);
}

export function isClaudeProcess(psArgs: string): boolean {
  return psArgs.split("\n").some((line) => /(^|\/)claude(\s|$)/.test(line.trim()));
}

/** Whether names in ``directory`` that differ only in case collide. */
function folds(directory: string): boolean {
  const probe = join(directory, `Case-Probe-${process.pid}-${Date.now()}`);
  closeSync(openSync(probe, "wx"));
  try {
    return existsSync(join(directory, swapCase(basename(probe))));
  } finally {
    rmSync(probe, { force: true });
  }
}

function swapCase(s: string): string {
  return [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
}

export const hooks = {
  claudeRunning,
  now: () => new Date(),
  folds: (dir: string) => folds(dir),
  staged: (_rel: string) => {}, // a cached file the pull decided to remap
  historyLockWaitMs: 5_000, // how long a swap waits for Claude Code's prompt history lock
};
