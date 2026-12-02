/**
 * The two libc calls Node's fs API doesn't offer: flock(2), for locks the
 * kernel drops when the process dies, and utimensat(2), to copy an mtime
 * to the nanosecond (fs.utimesSync takes a double, which loses the last
 * digits). Each falls back to a portable approximation when libc can't be
 * loaded.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, openSync, utimesSync } from "node:fs";

const isDarwin = process.platform === "darwin";
const LOCK_EX = 2;
const LOCK_NB = 4;
const AT_FDCWD = isDarwin ? -2 : -100;
const AT_SYMLINK_NOFOLLOW = isDarwin ? 0x20 : 0x100;

type Libc = {
  flock: (fd: number, op: number) => number;
  utimensat: (dirfd: number, path: Uint8Array, times: Uint8Array, flags: number) => number;
};

let libc: Libc | null | undefined;

function load(): Libc | null {
  if (libc !== undefined) return libc;
  const names = isDarwin ? ["libc.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6"];
  for (const name of names) {
    try {
      const lib = dlopen(name, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        utimensat: {
          args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      });
      libc = {
        flock: (fd, op) => lib.symbols.flock(fd, op),
        utimensat: (dirfd, path, times, flags) =>
          lib.symbols.utimensat(dirfd, ptr(path), ptr(times), flags),
      };
      return libc;
    } catch {
      // try the next name
    }
  }
  libc = null;
  return libc;
}

/** An exclusive, non-blocking lock on ``path`` (created if missing).
 * Returns a release function, or null when another process holds it. */
export function tryLock(path: string): (() => void) | null {
  const fd = openSync(path, "a");
  const c = load();
  if (c === null) {
    // no flock: an fd is still held, but nothing excludes another process
    return () => closeSync(fd);
  }
  if (c.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    return null;
  }
  return () => closeSync(fd);
}

function cString(s: string): Uint8Array {
  const bytes = Buffer.from(s, "utf8");
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes);
  return out;
}

/** Set atime and mtime (nanoseconds since the epoch) without following a symlink. */
export function setTimesNs(path: string, atimeNs: bigint, mtimeNs: bigint): void {
  const c = load();
  if (c !== null) {
    const times = new Uint8Array(32); // struct timespec[2]: {i64 sec, i64 nsec}
    const view = new DataView(times.buffer);
    const billion = 1_000_000_000n;
    view.setBigInt64(0, atimeNs / billion, true);
    view.setBigInt64(8, atimeNs % billion, true);
    view.setBigInt64(16, mtimeNs / billion, true);
    view.setBigInt64(24, mtimeNs % billion, true);
    if (c.utimensat(AT_FDCWD, cString(path), times, AT_SYMLINK_NOFOLLOW) === 0) return;
  }
  utimesSync(path, Number(atimeNs) / 1e9, Number(mtimeNs) / 1e9);
}
