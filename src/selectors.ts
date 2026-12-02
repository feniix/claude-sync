/** Project selectors from the command line, and suggestions for typos. */

import { isAbsolute, join, normalize } from "node:path";
import { encodePath } from "./remap.ts";
import { SyncError } from "./scope.ts";

/**
 * CLI project selectors as encoded project directory names. A selector
 * starting with "-" is an encoded name (as status shows it); anything else
 * is a path, relative to the current directory. Symlinks are kept as typed:
 * Claude Code keys sessions by the literal cwd.
 */
export function resolveProjects(selectors: string[]): string[] {
  const names = new Set<string>();
  for (let sel of selectors) {
    sel = sel.trim();
    if (!sel) continue;
    if (sel.startsWith("-")) names.add(sel);
    else names.add(encodePath(normalize(isAbsolute(sel) ? sel : join(process.cwd(), sel)).replace(/(.)\/+$/, "$1")));
  }
  return [...names];
}

/** The closest of ``options`` to ``word``, if any is close enough (like difflib's 0.6 cutoff). */
export function closeMatch(word: string, options: Iterable<string>): string | null {
  let best: string | null = null;
  let bestScore = 0.6;
  for (const o of options) {
    const score = 1 - editDistance(word, o) / Math.max(word.length, o.length, 1);
    if (score >= bestScore) [best, bestScore] = [o, score];
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export function unknownProjectsError(missing: string[], known: Set<string>): SyncError {
  const parts = missing.map((n) => {
    const close = closeMatch(n, known);
    return close ? `${n} (did you mean ${close}?)` : n;
  });
  return new SyncError(`unknown local project(s): ${parts.join("; ")} — run claude-sync status for the list`);
}
