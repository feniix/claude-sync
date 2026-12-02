/**
 * Prompt history (~/.claude/history.jsonl, what ↑ and Ctrl-R recall) is one
 * file both machines add to, so it is merged, never copied: both sides'
 * entries are kept, exact duplicates dropped, and the result sorted by
 * timestamp. Only an entry's `project` moves between homes; prompt text
 * stays as typed. Both sides' merges run on this machine (ADR 0002); the
 * files are read and replaced in history-files.ts, under Claude Code's lock.
 */

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchRemote, readRegular, swapLocal, swapRemote } from "./history-files.ts";
import type { PathMapper } from "./remap.ts";
import { SyncError } from "./scope.ts";
import type { Transport } from "./transport.ts";

const FILE = "history.jsonl";
const ATTEMPTS = 3;

/** key: canonical JSON, for duplicates; line: what is written; readable:
 * false for a line that isn't a JSON object, kept as is on its own side. */
type Entry = { key: string; line: string; timestamp: number; readable: boolean };

/** What a merge did: entries the destination gained, and lines on either
 * side that aren't JSON, left where they are. */
export type HistoryResult = { gained: number; unreadable: number };

/** JSON with every object's keys sorted, so equal entries compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b))));
  });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A prompt history file's text; invalid UTF-8 stops the merge rather than be replaced. */
export function decode(bytes: Uint8Array, source: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new SyncError(`${source} is not valid UTF-8 — prompt history left unmerged`);
  }
}

/** ``line`` with its project value replaced in place, so nothing else in it
 * is re-serialized; the whole entry re-serialized if that can't be done. */
function withProject(line: string, entry: Record<string, unknown>, moved: string): string {
  const from = `"project":${JSON.stringify(entry.project)}`;
  const at = line.indexOf(from);
  if (at >= 0 && line.indexOf(from, at + 1) < 0) return `${line.slice(0, at)}"project":${JSON.stringify(moved)}${line.slice(at + from.length)}`;
  return JSON.stringify({ ...entry, project: moved });
}

/**
 * The entries of a prompt history file's text, `project` moved through
 * mapper. A line is written back as it was, apart from a moved project. An
 * entry whose project wouldn't come back as itself from the other side is
 * left out: it stays on its own side. A line that isn't a JSON object
 * (damaged, or half-written when Claude Code crashed) is kept as is, as
 * Claude Code keeps it: it sorts after the entry before it and is never
 * sent to the other side.
 */
export function parseEntries(text: string, source: string, mapper?: PathMapper): Entry[] {
  const out: Entry[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = null;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      out.push({ key: `\0${source}:${i}`, line, timestamp: out.at(-1)?.timestamp ?? 0, readable: false });
      continue;
    }
    const entry = value as Record<string, unknown>;
    let written = line;
    if (mapper && typeof entry.project === "string") {
      const moved = mapper.remapPathCrossing(entry.project);
      if (moved === null) continue;
      if (moved !== entry.project) {
        written = withProject(line, entry, moved);
        entry.project = moved;
      }
    }
    out.push({ key: canonical(entry), line: written, timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0, readable: true });
  }
  return out;
}

/** ``ours`` with ``theirs`` merged in, oldest first; how many entries ours
 * gained, and how many lines on either side weren't JSON. */
export function mergeEntries(ours: Entry[], theirs: Entry[]): HistoryResult & { text: string } {
  const seen = new Set<string>();
  const merged: Entry[] = [];
  for (const e of [...ours, ...theirs.filter((t) => t.readable)]) {
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    merged.push(e);
  }
  const before = new Set(ours.map((e) => e.key)).size;
  const sorted = merged.toSorted((a, b) => a.timestamp - b.timestamp); // stable: ties keep their order
  const unreadable = [...ours, ...theirs].filter((e) => !e.readable).length;
  // every line ends in a newline: a half-written last one is sealed, as Claude Code seals it
  return { text: sorted.map((e) => `${e.line}\n`).join(""), gained: merged.length - before, unreadable };
}

/** Merge the remote's prompt history into this machine's. */
export function pullHistory(t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean): HistoryResult {
  const local = join(localHome, ".claude", FILE);
  const remote = t.remoteClaudePath(FILE);
  const source = `${t.host || "remote"}:${remote}`;
  const fetched = fetchRemote(t, remote, tmp);
  const theirs = parseEntries(fetched ? decode(fetched.bytes, source) : "", source, mapper);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const mine = readRegular(local);
    const { text, ...result } = mergeEntries(parseEntries(mine ? decode(mine.bytes, local) : "", local), theirs);
    if (dryRun || result.gained === 0) return result;
    if (swapLocal(local, text, mine?.seen ?? null)) return result;
  }
  throw new SyncError(`${local} kept changing while merging prompt history; try again`);
}

/** Merge this machine's prompt history into the remote's. */
export function pushHistory(t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean): HistoryResult {
  const local = join(localHome, ".claude", FILE);
  const mine = readRegular(local);
  if (mine === null) return { gained: 0, unreadable: 0 };
  const ours = parseEntries(decode(mine.bytes, local), local, mapper);
  const remote = t.remoteClaudePath(FILE);
  const source = `${t.host || "remote"}:${remote}`;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const fetched = fetchRemote(t, remote, tmp);
    const { text, ...result } = mergeEntries(parseEntries(fetched ? decode(fetched.bytes, source) : "", source), ours);
    if (dryRun || result.gained === 0) return result;
    const merged = join(tmp, `history.merged-${randomUUID()}.jsonl`);
    writeFileSync(merged, text, { mode: 0o600 });
    if (swapRemote(t, merged, remote, fetched?.bytes.length ?? null)) return result;
  }
  throw new SyncError(`${remote} kept changing while merging prompt history; try again`);
}
