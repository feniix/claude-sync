/** Errors, temp dirs and locks released in order, also on a signal. */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { tryLock } from "./libc.ts";

export const TEMP_PREFIX = "claude-sync-";

export class SyncError extends Error {}

export type Defer = (c: () => void) => void;

/** Temp dirs and locks to drop if the process is interrupted. */
const cleanups = new Set<() => void>();
let handlersInstalled = false;

function installSignalHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      for (const c of [...cleanups].toReversed()) {
        try {
          c();
        } catch {
          // keep going
        }
      }
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}

/** Run fn with resources released in reverse order, also on a signal. */
export function withScope<T>(fn: (defer: Defer) => T): T {
  installSignalHandlers();
  const mine: Array<() => void> = [];
  const defer = (c: () => void) => {
    mine.push(c);
    cleanups.add(c);
  };
  try {
    return fn(defer);
  } finally {
    for (const c of mine.toReversed()) {
      cleanups.delete(c);
      c();
    }
  }
}

export function tempDir(defer: Defer, parent = tmpdir()): string {
  const dir = mkdtempSync(join(parent, TEMP_PREFIX));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function lock(path: string, message: string, defer: Defer): void {
  mkdirSync(dirname(path), { recursive: true });
  const release = tryLock(path);
  if (release === null) throw new SyncError(message);
  defer(release);
}
