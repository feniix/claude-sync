/** Optional [sync] items: prompt history (merged), agents and skills (verbatim). */

import { join } from "node:path";
import type { Config } from "./config.ts";
import { pullHistory, pushHistory } from "./history.ts";
import type { PathMapper } from "./remap.ts";
import { isDir, type Transport } from "./transport.ts";

export type Log = (msg: string) => void;

/** rsync change lines for agents and skills; entries prompt history gained, null when off. */
export type ExtrasResult = { changes: string[]; promptHistory: number | null };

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

export function pushExtras({ cfg, t, localHome, mapper, tmp, dryRun, log }: ExtrasContext): ExtrasResult {
  const changes: string[] = [];
  const claudeDir = join(localHome, ".claude");
  let promptHistory: number | null = null;
  if (cfg.include_history) {
    log("merging prompt history…");
    promptHistory = pushHistory(t, localHome, mapper, tmp, dryRun);
  }
  for (const [flag, name] of EXTRAS) {
    const src = join(claudeDir, name);
    if (cfg[flag] && isDir(src)) {
      log(`syncing ${name}…`);
      changes.push(...relabel(t.rsync(`${src}/`, `${t.remoteArg(t.remoteClaudePath(name))}/`, { dryRun }), name));
    }
  }
  return { changes, promptHistory };
}

export function pullExtras({ cfg, t, localHome, mapper, tmp, dryRun, log }: ExtrasContext): ExtrasResult {
  const changes: string[] = [];
  const claudeDir = join(localHome, ".claude");
  let promptHistory: number | null = null;
  if (cfg.include_history) {
    log("merging prompt history…");
    promptHistory = pullHistory(t, localHome, mapper, tmp, dryRun);
  }
  for (const [flag, name] of EXTRAS) {
    const remoteDir = t.remoteClaudePath(name);
    if (cfg[flag] && t.remoteExists(remoteDir)) {
      log(`fetching ${name}…`);
      changes.push(...relabel(t.rsync(`${t.remoteArg(remoteDir)}/`, `${join(claudeDir, name)}/`, { dryRun }), name));
    }
  }
  return { changes, promptHistory };
}
