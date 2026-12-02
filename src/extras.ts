/** Optional [sync] items: history (remapped), agents and skills (verbatim). */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { type PathMapper, remapFile } from "./remap.ts";
import { isDir, type Transport } from "./transport.ts";

export type Log = (msg: string) => void;

export type ExtrasContext = { cfg: Config; t: Transport; localHome: string; mapper: PathMapper; tmp: string; dryRun: boolean; log: Log };

/** Prefix itemized rsync paths so summaries group them sensibly. */
function relabel(lines: string[], prefix: string): string[] {
  return lines.flatMap((l) => {
    const m = /^(\S+)\s+(.+)$/.exec(l);
    return m ? [`${m[1]} ${prefix}/${m[2]}`] : [];
  });
}

const EXTRAS = [
  ["include_agents", "agents"],
  ["include_skills", "skills"],
] as const;

export function pushExtras({ cfg, t, localHome, mapper, tmp, dryRun, log }: ExtrasContext): string[] {
  const changes: string[] = [];
  const claudeDir = join(localHome, ".claude");
  const history = join(claudeDir, "history.jsonl");
  if (cfg.include_history && existsSync(history)) {
    log("syncing history…");
    const staged = join(tmp, "history.jsonl");
    remapFile(history, staged, mapper);
    changes.push(...t.rsync(staged, t.remoteArg(t.remoteClaudePath("history.jsonl")), { dryRun }));
  }
  for (const [flag, name] of EXTRAS) {
    const src = join(claudeDir, name);
    if (cfg[flag] && isDir(src)) {
      log(`syncing ${name}…`);
      changes.push(...relabel(t.rsync(`${src}/`, `${t.remoteArg(t.remoteClaudePath(name))}/`, { dryRun }), name));
    }
  }
  return changes;
}

export function pullExtras({ cfg, t, localHome, mapper, tmp, dryRun, log }: ExtrasContext): string[] {
  const changes: string[] = [];
  const claudeDir = join(localHome, ".claude");
  const remoteHistory = t.remoteClaudePath("history.jsonl");
  if (cfg.include_history && t.remoteExists(remoteHistory)) {
    log("fetching history…");
    const raw = join(tmp, "history.raw.jsonl");
    const staged = join(tmp, "history.jsonl");
    t.rsync(t.remoteArg(remoteHistory), raw);
    remapFile(raw, staged, mapper);
    if (!dryRun) mkdirSync(claudeDir, { recursive: true });
    changes.push(...t.rsync(staged, join(claudeDir, "history.jsonl"), { dryRun }));
  }
  for (const [flag, name] of EXTRAS) {
    const remoteDir = t.remoteClaudePath(name);
    if (cfg[flag] && t.remoteExists(remoteDir)) {
      log(`fetching ${name}…`);
      changes.push(...relabel(t.rsync(`${t.remoteArg(remoteDir)}/`, `${join(claudeDir, name)}/`, { dryRun }), name));
    }
  }
  return changes;
}
