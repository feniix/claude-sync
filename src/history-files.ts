/**
 * Reading and replacing prompt history files, on this machine and on the
 * remote, under Claude Code's own lock.
 *
 * Claude Code (2.1.x) takes a proper-lockfile lock around every append to
 * history.jsonl and every rewrite of it (retention prune, purge): the
 * directory history.jsonl.lock, treated as stale once its mtime is 10 s
 * old. An append that finds it held retries for a moment, then keeps its
 * prompts pending and writes them later, so holding it briefly loses
 * nothing. A swap takes it, checks the file is still the one that was
 * merged, keeps the old one as .bak, renames the merged file in, and lets
 * go; it never waits on the network while holding it.
 */

import { randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hooks } from "./hooks.ts";
import { SyncError, withScope } from "./scope.ts";
import { shellQuote, type Transport } from "./transport.ts";

const LOCK_STALE_MS = 10_000; // Claude Code's
const STAGED = ".claude-sync-";
const ABANDONED_MS = 60 * 60_000; // a staged file this old was left by an interrupted sync

const notRegular = (where: string) => new SyncError(`${where} is not a regular file — prompt history left unmerged`);

/** What a file was when read: compared again under the lock before replacing it. */
export type Seen = { size: number; mtimeMs: number };

/** A regular file's bytes, read without following a symlink or blocking on a
 * FIFO; null when it is missing. Anything else is refused. */
export function readRegular(path: string): { bytes: Buffer; seen: Seen } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "ENXIO" || code === "EOPNOTSUPP") throw notRegular(path);
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw notRegular(path);
    const bytes = readFileSync(fd);
    // stat after reading: a prompt added in between makes size and length differ, and the swap retry
    return { bytes, seen: { size: bytes.length, mtimeMs: fstatSync(fd).mtimeMs } };
  } finally {
    closeSync(fd);
  }
}

const stagedName = (path: string) => `${path}${STAGED}${randomUUID()}`;

/** Remove staged files an interrupted sync left beside ``path``. */
function clearAbandoned(path: string): void {
  const prefix = `${basename(path)}${STAGED}`;
  const dir = dirname(path);
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix)) continue;
    try {
      const s = lstatSync(join(dir, name));
      if (s.isFile() && Date.now() - s.mtimeMs > ABANDONED_MS) rmSync(join(dir, name), { force: true });
    } catch {
      // gone meanwhile
    }
  }
}

/** Take Claude Code's lock on ``path``; returns its release. */
function lockHistory(path: string): () => void {
  const dir = `${path}.lock`;
  const until = Date.now() + hooks.historyLockWaitMs;
  for (;;) {
    try {
      mkdirSync(dir);
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let age = 0;
    try {
      age = Date.now() - lstatSync(dir).mtimeMs;
    } catch {
      continue; // released meanwhile
    }
    if (age > LOCK_STALE_MS) {
      rmSync(dir, { recursive: true, force: true }); // as Claude Code would
      continue;
    }
    if (Date.now() > until) throw new SyncError(`${path} stayed locked (${dir}) — Claude Code is writing to it; try again`);
    Bun.sleepSync(50);
  }
}

/** Whether ``path`` is still what ``seen`` describes (null: still missing). */
function unchanged(path: string, seen: Seen | null): boolean {
  let s: ReturnType<typeof lstatSync>;
  try {
    s = lstatSync(path);
  } catch {
    return seen === null;
  }
  if (!s?.isFile()) throw notRegular(path);
  return seen !== null && s.size === seen.size && s.mtimeMs === seen.mtimeMs;
}

/** Copy ``path`` to its .bak: written beside it first, so a failed copy keeps the old .bak. */
function backUp(path: string, staged: string): void {
  const bak = `${path}.bak`;
  try {
    if (lstatSync(bak).isDirectory()) throw notRegular(bak);
  } catch (e) {
    if (e instanceof SyncError) throw e;
  }
  copyFileSync(path, staged, constants.COPYFILE_EXCL);
  renameSync(staged, bak); // replaces a symlink there, never writes through it
}

/** Replace ``path`` with ``text``, keeping a .bak, if it is still as ``seen``.
 * False when it changed since. */
export function swapLocal(path: string, text: string, seen: Seen | null): boolean {
  mkdirSync(dirname(path), { recursive: true });
  clearAbandoned(path);
  const staged = stagedName(path);
  const bak = stagedName(path);
  return withScope((defer) => {
    defer(() => {
      rmSync(staged, { force: true });
      rmSync(bak, { force: true });
    });
    writeFileSync(staged, text, { mode: 0o600, flag: "wx" });
    defer(lockHistory(path));
    if (!unchanged(path, seen)) return false; // Claude Code added a prompt meanwhile
    if (seen !== null) backUp(path, bak);
    renameSync(staged, path);
    return true;
  });
}

/** The remote prompt history, fetched into ``dir``; null when it is missing. */
export function fetchRemote(t: Transport, remote: string, dir: string): { bytes: Buffer; seen: Seen } | null {
  const where = `${remote}${t.host ? ` on ${t.host}` : ""}`;
  const f = shellQuote(remote);
  const r = t.sh(`if [ -L ${f} ]; then echo other; elif [ -f ${f} ]; then echo file; elif [ -e ${f} ]; then echo other; else echo missing; fi\n`);
  const kind = r.stdout.trim().split("\n").at(-1) ?? ""; // after anything a login script printed
  if (r.code !== 0 || !["file", "missing", "other"].includes(kind)) throw new SyncError(`could not check ${where}: ${r.stderr.trim() || `exit ${r.code}`}`);
  if (kind === "other") throw notRegular(where);
  if (kind === "missing") return null;
  const local = join(dir, `history.remote-${randomUUID()}.jsonl`);
  t.rsync(t.remoteArg(remote), local, { newerWins: false });
  const got = readRegular(local); // refuses a symlink that replaced the file after the check
  if (got === null) throw new SyncError(`could not fetch ${where}`);
  return got;
}

const RETRY = 3;
const NOT_A_FILE = 4;
const FAILED = 5;
const LOCKED = 6;
const SSH_LOST = 255;

/** The script that swaps ``staged`` in for ``remote`` on the remote, under the lock. */
function swapScript(remote: string, staged: string, size: number | null): string {
  const [f, s, b, t, l] = [remote, staged, `${remote}.bak`, `${staged}.bak`, `${remote}.lock`].map(shellQuote);
  const notFile = `[ -L ${f} ] || { [ -e ${f} ] && [ ! -f ${f} ]; }`;
  const tries = Math.max(1, Math.ceil(hooks.historyLockWaitMs / 100));
  return [
    "held=",
    `finish() { rm -f ${s} ${t}; if [ -n "$held" ]; then rmdir ${l} 2>/dev/null; fi; }`,
    `fail() { finish; exit "$1"; }`,
    `trap 'fail ${FAILED}' HUP INT TERM`,
    `find ${shellQuote(dirname(remote))} -maxdepth 1 -name ${shellQuote(`${basename(remote)}${STAGED}*`)} -mmin +${ABANDONED_MS / 60_000} -exec rm -f {} + 2>/dev/null`,
    "tries=0",
    `until mkdir ${l} 2>/dev/null; do`,
    `  m=$(stat -c %Y ${l} 2>/dev/null || stat -f %m ${l} 2>/dev/null)`,
    `  case "$m" in ''|*[!0-9]*) ;; *) if [ $(( $(date +%s) - m )) -gt ${LOCK_STALE_MS / 1000} ]; then rmdir ${l} 2>/dev/null; fi;; esac`,
    `  tries=$((tries + 1)); if [ "$tries" -ge ${tries} ]; then fail ${LOCKED}; fi`,
    "  sleep 0.1 2>/dev/null || sleep 1",
    "done",
    "held=1",
    `if ${notFile}; then fail ${NOT_A_FILE}; fi`,
    `if [ -f ${f} ]; then n=$(wc -c < ${f}) || fail ${FAILED}; n=$(echo $n); case "$n" in ''|*[!0-9]*) fail ${FAILED};; esac; else n=missing; fi`,
    `if [ "$n" != ${size ?? "missing"} ]; then fail ${RETRY}; fi`,
    `if [ -f ${f} ]; then`,
    `  if [ -d ${b} ]; then echo ${shellQuote(`${remote}.bak is a directory`)} >&2; fail ${FAILED}; fi`,
    `  cp -p ${f} ${t} && mv -f ${t} ${b} || fail ${FAILED}`,
    "fi",
    `chmod 600 ${s} && mv -f ${s} ${f} || fail ${FAILED}`,
    "finish",
    "",
  ].join("\n");
}

/** Upload ``file`` beside ``remote`` and swap it in, keeping a .bak, if the
 * remote file is still ``size`` bytes (null: still missing). False when it
 * changed. A step that fails leaves the live file alone. */
export function swapRemote(t: Transport, file: string, remote: string, size: number | null): boolean {
  const where = `${remote}${t.host ? ` on ${t.host}` : ""}`;
  const mk = t.sh(`mkdir -p ${shellQuote(dirname(remote))}\n`);
  if (mk.code !== 0) throw new SyncError(`could not create ${dirname(remote)}: ${mk.stderr.trim()}`);
  const staged = stagedName(remote);
  t.rsync(file, t.remoteArg(staged), { newerWins: false });
  const r = t.sh(swapScript(remote, staged, size));
  if (r.code === 0) return true;
  if (r.code === RETRY) return false;
  if (r.code === NOT_A_FILE) throw notRegular(where);
  if (r.code === LOCKED) throw new SyncError(`${where} stayed locked (${remote}.lock) — Claude Code is writing to it there; try again`);
  if (r.code === SSH_LOST && t.host) {
    throw new SyncError(`lost the connection while replacing ${where} — it may already be replaced; the next sync merges again`);
  }
  throw new SyncError(`could not replace ${where}: ${r.stderr.trim() || `exit ${r.code}`}`);
}
