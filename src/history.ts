/**
 * Prompt history (~/.claude/history.jsonl, what ↑ and Ctrl-R recall) is one
 * file both machines add to, so it is merged, never copied: both sides'
 * entries are kept, exact duplicates dropped, and the result sorted by
 * timestamp. Only an entry's `project` moves between homes; prompt text
 * stays as typed. Both sides' merges run on this machine (ADR 0002).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PathMapper } from "./remap.ts";
import { SyncError } from "./scope.ts";
import { shellQuote, type Transport } from "./transport.ts";

const FILE = "history.jsonl";
const ATTEMPTS = 3;

type Entry = { key: string; timestamp: number };

/** JSON with every object's keys sorted, so equal entries compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b))));
  });
}

/** The entries of a prompt history file's text, `project` moved through mapper. */
export function parseEntries(text: string, source: string, mapper?: PathMapper): Entry[] {
  const out: Entry[] = [];
  for (const [i, line] of text.split("\n").entries()) {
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
    if (mapper && typeof entry.project === "string") entry.project = mapper.remapText(entry.project);
    out.push({ key: canonical(entry), timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0 });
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
  return { text: sorted.map((e) => `${e.key}\n`).join(""), gained: merged.length - before };
}

const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0);

/** Merge the remote's prompt history into this machine's. Returns entries gained. */
export function pullHistory(t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean): number {
  const local = join(localHome, ".claude", FILE);
  const remote = t.remoteClaudePath(FILE);
  const fetched = join(tmp, "history.remote.jsonl");
  if (t.remoteExists(remote)) t.rsync(t.remoteArg(remote), fetched);
  const theirs = parseEntries(existsSync(fetched) ? readFileSync(fetched, "utf8") : "", `${t.host || "remote"}:${remote}`, mapper);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = sizeOf(local);
    const { text, gained } = mergeEntries(parseEntries(existsSync(local) ? readFileSync(local, "utf8") : "", local), theirs);
    if (dryRun || gained === 0) return gained;
    mkdirSync(dirname(local), { recursive: true });
    const staged = `${local}.claude-sync-${process.pid}`;
    writeFileSync(staged, text, { mode: 0o600 });
    if (sizeOf(local) !== before) {
      rmSync(staged, { force: true }); // Claude Code added a prompt meanwhile: merge again
      continue;
    }
    if (existsSync(local)) copyFileSync(local, `${local}.bak`);
    renameSync(staged, local);
    return gained;
  }
  throw new SyncError(`${local} kept changing while merging prompt history; try again`);
}

/** Merge this machine's prompt history into the remote's. Returns entries gained there. */
export function pushHistory(t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean): number {
  const local = join(localHome, ".claude", FILE);
  if (!existsSync(local)) return 0;
  const ours = parseEntries(readFileSync(local, "utf8"), local, mapper);
  const remote = t.remoteClaudePath(FILE);
  const fetched = join(tmp, "history.remote.jsonl");
  const merged = join(tmp, "history.merged.jsonl");
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    rmSync(fetched, { force: true });
    if (t.remoteExists(remote)) t.rsync(t.remoteArg(remote), fetched);
    const before = sizeOf(fetched);
    const { text, gained } = mergeEntries(parseEntries(existsSync(fetched) ? readFileSync(fetched, "utf8") : "", `${t.host || "remote"}:${remote}`), ours);
    if (dryRun || gained === 0) return gained;
    writeFileSync(merged, text, { mode: 0o600 });
    if (swapRemote(t, merged, remote, before)) return gained;
  }
  throw new SyncError(`${remote} kept changing while merging prompt history; try again`);
}

/** Upload ``file`` beside ``remote`` and swap it in, keeping a .bak, only if
 * the remote file is still ``size`` bytes. False when it changed. */
function swapRemote(t: Transport, file: string, remote: string, size: number): boolean {
  const staged = `${remote}.claude-sync-${process.pid}`;
  t.sh(`mkdir -p ${shellQuote(dirname(remote))}`);
  t.rsync(file, t.remoteArg(staged));
  const f = shellQuote(remote);
  const s = shellQuote(staged);
  const r = t.sh(
    `if [ -f ${f} ]; then n=$(wc -c < ${f}); else n=0; fi; ` +
      `if [ "$n" -ne ${size} ]; then rm -f ${s}; exit 3; fi; ` +
      `if [ -f ${f} ]; then cp -p ${f} ${f}.bak; fi; chmod 600 ${s} && mv ${s} ${f}`,
  );
  if (r.code === 3) return false;
  if (r.code !== 0) throw new SyncError(`could not replace ${remote}: ${r.stderr.trim()}`);
  return true;
}
