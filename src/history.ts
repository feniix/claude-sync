/**
 * Prompt history (~/.claude/history.jsonl, what ↑ and Ctrl-R recall) is one
 * file both machines add to, so it is merged, never copied: both sides'
 * entries are kept, exact duplicates dropped, and the result sorted by
 * timestamp. Only an entry's `project` moves between homes; prompt text
 * stays as typed. Both sides' merges run on this machine (ADR 0002).
 *
 * A file is replaced whole, after keeping the old one as .bak, and only if
 * it is still the size it was when merged. Claude Code takes no lock, so a
 * prompt it adds between that last check and the rename is lost (it stays
 * in .bak only if it landed before the backup); the window is a rename.
 */

import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PathMapper } from "./remap.ts";
import { SyncError } from "./scope.ts";
import { shellQuote, type Transport } from "./transport.ts";

const FILE = "history.jsonl";
const ATTEMPTS = 3;

/** key: canonical JSON, for duplicates; line: what is written. */
type Entry = { key: string; line: string; timestamp: number };

/** JSON with every object's keys sorted, so equal entries compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b))));
  });
}

/**
 * The entries of a prompt history file's text, `project` moved through
 * mapper. A line is written back as it was unless its project changed.
 */
export function parseEntries(text: string, source: string, mapper?: PathMapper): Entry[] {
  const out: Entry[] = [];
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new SyncError(`${source} line ${i + 1} is not JSON — prompt history left unmerged`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new SyncError(`${source} line ${i + 1} is not a JSON object — prompt history left unmerged`);
    }
    const entry = value as Record<string, unknown>;
    let written = line;
    if (mapper && typeof entry.project === "string") {
      const moved = mapper.remapPathReturning(entry.project);
      if (moved !== entry.project) {
        entry.project = moved;
        written = JSON.stringify(entry);
      }
    }
    out.push({ key: canonical(entry), line: written, timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0 });
  }
  return out;
}

/** ``ours`` with ``theirs`` merged in, oldest first, and how many entries ours gained. */
export function mergeEntries(ours: Entry[], theirs: Entry[]): { text: string; gained: number } {
  const seen = new Set<string>();
  const merged: Entry[] = [];
  for (const e of [...ours, ...theirs]) {
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    merged.push(e);
  }
  const before = new Set(ours.map((e) => e.key)).size;
  const sorted = merged.toSorted((a, b) => a.timestamp - b.timestamp); // stable: ties keep their order
  return { text: sorted.map((e) => `${e.line}\n`).join(""), gained: merged.length - before };
}

/** Size of a regular file, or null when it is missing; anything else is refused. */
function localSize(path: string): number | null {
  let s: ReturnType<typeof lstatSync>;
  try {
    s = lstatSync(path);
  } catch {
    return null;
  }
  if (!s?.isFile()) throw new SyncError(`${path} is not a regular file — prompt history left unmerged`);
  return s.size;
}

const stagedName = (path: string) => `${path}.claude-sync-${randomUUID()}`;

/** The remote prompt history, fetched into ``dir``: its text, or "" when missing. */
function fetchRemote(t: Transport, remote: string, dir: string): { text: string; size: number } {
  const f = shellQuote(remote);
  const r = t.sh(`if [ -L ${f} ]; then echo other; elif [ -f ${f} ]; then echo file; elif [ -e ${f} ]; then echo other; else echo missing; fi`);
  const kind = r.stdout.trim();
  if (r.code !== 0 || !["file", "missing", "other"].includes(kind)) {
    throw new SyncError(`could not check ${remote}${t.host ? ` on ${t.host}` : ""}: ${r.stderr.trim() || `exit ${r.code}`}`);
  }
  if (kind === "other") throw new SyncError(`${remote}${t.host ? ` on ${t.host}` : ""} is not a regular file — prompt history left unmerged`);
  if (kind === "missing") return { text: "", size: 0 };
  const local = join(dir, `history.remote-${randomUUID()}.jsonl`);
  t.rsync(t.remoteArg(remote), local, { newerWins: false });
  return { text: readFileSync(local, "utf8"), size: lstatSync(local).size };
}

/** Merge the remote's prompt history into this machine's. Returns entries gained. */
export function pullHistory(t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean): number {
  const local = join(localHome, ".claude", FILE);
  const remote = t.remoteClaudePath(FILE);
  const theirs = parseEntries(fetchRemote(t, remote, tmp).text, `${t.host || "remote"}:${remote}`, mapper);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = localSize(local);
    const { text, gained } = mergeEntries(parseEntries(before === null ? "" : readFileSync(local, "utf8"), local), theirs);
    if (dryRun || gained === 0) return gained;
    if (swapLocal(local, text, before)) return gained;
  }
  throw new SyncError(`${local} kept changing while merging prompt history; try again`);
}

/** Replace ``path`` with ``text``, keeping a .bak, only if it is still
 * ``size`` bytes (null: still missing). False when it changed. */
function swapLocal(path: string, text: string, size: number | null): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const staged = stagedName(path);
  writeFileSync(staged, text, { mode: 0o600, flag: "wx" });
  try {
    if (size !== null) {
      rmSync(`${path}.bak`, { force: true }); // never write through a link left there
      copyFileSync(path, `${path}.bak`);
    }
    if (localSize(path) !== size) return false; // Claude Code added a prompt meanwhile
    renameSync(staged, path);
    return true;
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Merge this machine's prompt history into the remote's. Returns entries gained there. */
export function pushHistory(t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean): number {
  const local = join(localHome, ".claude", FILE);
  if (localSize(local) === null) return 0;
  const ours = parseEntries(readFileSync(local, "utf8"), local, mapper);
  const remote = t.remoteClaudePath(FILE);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const fetched = fetchRemote(t, remote, tmp);
    const { text, gained } = mergeEntries(parseEntries(fetched.text, `${t.host || "remote"}:${remote}`), ours);
    if (dryRun || gained === 0) return gained;
    const merged = join(tmp, `history.merged-${randomUUID()}.jsonl`);
    writeFileSync(merged, text, { mode: 0o600 });
    if (swapRemote(t, merged, remote, fetched.size)) return gained;
  }
  throw new SyncError(`${remote} kept changing while merging prompt history; try again`);
}

const RETRY = 3;
const NOT_A_FILE = 4;
const FAILED = 5;

/** Upload ``file`` beside ``remote`` and swap it in, keeping a .bak, only if
 * the remote file is still ``size`` bytes. False when it changed. Any step
 * that fails leaves the live file alone. */
function swapRemote(t: Transport, file: string, remote: string, size: number): boolean {
  const where = `${remote}${t.host ? ` on ${t.host}` : ""}`;
  const mk = t.sh(`mkdir -p ${shellQuote(dirname(remote))}`);
  if (mk.code !== 0) throw new SyncError(`could not create ${dirname(remote)}: ${mk.stderr.trim()}`);
  const staged = stagedName(remote);
  t.rsync(file, t.remoteArg(staged), { newerWins: false });
  const [f, s, b] = [remote, staged, `${remote}.bak`].map(shellQuote);
  const notFile = `[ -L ${f} ] || { [ -e ${f} ] && [ ! -f ${f} ]; }`;
  const r = t.sh(
    [
      `fail() { rm -f ${s}; exit "$1"; }`,
      `if ${notFile}; then fail ${NOT_A_FILE}; fi`,
      `if [ -f ${f} ]; then rm -f ${b} && cp -p ${f} ${b} || fail ${FAILED}; n=$(wc -c < ${f}) || fail ${FAILED}; else n=0; fi`,
      `n=$(echo $n); case "$n" in ''|*[!0-9]*) fail ${FAILED};; esac`,
      `if [ "$n" -ne ${size} ]; then fail ${RETRY}; fi`,
      `if ${notFile}; then fail ${NOT_A_FILE}; fi`,
      `chmod 600 ${s} && mv -f ${s} ${f} || fail ${FAILED}`,
    ].join("\n"),
  );
  if (r.code === RETRY) return false;
  if (r.code === NOT_A_FILE) throw new SyncError(`${where} is not a regular file — prompt history left unmerged`);
  if (r.code !== 0) throw new SyncError(`could not replace ${where}: ${r.stderr.trim() || `exit ${r.code}`}`);
  return true;
}
