/** Optional [sync] items: prompt history (merged), agents and skills (verbatim). */

import { join } from "node:path";
import type { Config } from "./config.ts";
import { type HistoryResult, pullHistory, pushHistory } from "./history.ts";
import type { PathMapper } from "./remap.ts";
import { isDir, type Transport } from "./transport.ts";

export type Log = (msg: string) => void;

/** rsync change lines for agents and skills; what the prompt history merge
 * did (null when off), or why it failed after the sessions went through. */
export type ExtrasResult = { changes: string[]; promptHistory: HistoryResult | null; promptHistoryError: string | null };

type Merge = (t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean) => HistoryResult;

/** Run a prompt history merge; a failure is reported, not thrown, since sessions already moved. */
function mergeHistory(merge: Merge, { cfg, t, localHome, mapper, tmp, dryRun, log }: ExtrasContext): Omit<ExtrasResult, "changes"> {
  if (!cfg.include_history) return { promptHistory: null, promptHistoryError: null };
  log("merging prompt history…");
  try {
    return { promptHistory: merge(t, localHome, mapper, tmp, dryRun), promptHistoryError: null };
  } catch (e) {
    // any failure, a filesystem one included: the sessions already went through
    return { promptHistory: null, promptHistoryError: e instanceof Error ? e.message : String(e) };
  }
}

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

export function pushExtras(ctx: ExtrasContext): ExtrasResult {
  const { cfg, t, localHome, dryRun, log } = ctx;
  const changes: string[] = [];
  const claudeDir = join(localHome, ".claude");
  const history = mergeHistory(pushHistory, ctx);
  for (const [flag, name] of EXTRAS) {
    const src = join(claudeDir, name);
    if (cfg[flag] && isDir(src)) {
      log(`syncing ${name}…`);
      changes.push(...relabel(t.rsync(`${src}/`, `${t.remoteArg(t.remoteClaudePath(name))}/`, { dryRun }), name));
    }
  }
  return { changes, ...history };
}

export function pullExtras(ctx: ExtrasContext): ExtrasResult {
  const { cfg, t, localHome, dryRun, log } = ctx;
  const changes: string[] = [];
  const claudeDir = join(localHome, ".claude");
  const history = mergeHistory(pullHistory, ctx);
  for (const [flag, name] of EXTRAS) {
    const remoteDir = t.remoteClaudePath(name);
    if (cfg[flag] && t.remoteExists(remoteDir)) {
      log(`fetching ${name}…`);
      changes.push(...relabel(t.rsync(`${t.remoteArg(remoteDir)}/`, `${join(claudeDir, name)}/`, { dryRun }), name));
    }
  }
  return { changes, ...history };
}
