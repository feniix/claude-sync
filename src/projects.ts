/**
 * Session-store inspection.
 *
 * Encoded directory names are lossy (every non-alphanumeric became "-"),
 * so a project's real path is recovered from the cwd fields Claude Code
 * writes into its session JSONL, and only trusted when it round-trips:
 * encode(cwd) == directory name. An unvalidated cwd is never used to build
 * mapping suggestions.
 */

import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { cmp, encodePath, type PathMapper } from "./remap.ts";
import { run, which } from "./proc.ts";

const CWD_SCAN_LINES = 25; // per session file

export function projectDirs(projectsDir: string): string[] {
  try {
    return readdirSync(projectsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .toSorted(cmp);
  } catch {
    return [];
  }
}

export function sessionFiles(projectDir: string): string[] {
  try {
    return readdirSync(projectDir).filter((n) => n.endsWith(".jsonl")).toSorted(cmp);
  } catch {
    return [];
  }
}

/**
 * The project's real path from its session files: [path, false] when a cwd
 * encodes to the directory name, [null, true] when cwds exist but none
 * match, [null, false] when there is no parseable cwd.
 */
export function recoverPath(projectDir: string): [string | null, boolean] {
  const name = basename(projectDir);
  let sawCwd = false;
  for (const session of sessionFiles(projectDir)) {
    let text: string;
    try {
      // only the first lines are needed; sessions can be large
      text = readHead(join(projectDir, session), 256 * 1024);
    } catch {
      continue;
    }
    const lines = text.split("\n").slice(0, CWD_SCAN_LINES);
    for (const line of lines) {
      let cwd: unknown;
      try {
        cwd = (JSON.parse(line) as { cwd?: unknown })?.cwd;
      } catch {
        continue;
      }
      if (typeof cwd !== "string" || !cwd) continue;
      sawCwd = true;
      if (encodePath(cwd) === name) return [cwd, false];
    }
  }
  return [null, sawCwd];
}

function readHead(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return new TextDecoder("utf-8").decode(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/** Whether a project dir name lies under one of the excluded path prefixes
 * (compared encoded, like the home check: the name is all there is). */
export function isExcluded(name: string, exclude: readonly string[]): boolean {
  return exclude.some((prefix) => {
    const enc = encodePath(prefix);
    return name === enc || name.startsWith(`${enc}-`);
  });
}

/** Anchored rsync exclude patterns for the project dirs under ``exclude``. */
export function excludePatterns(exclude: readonly string[]): string[] {
  return exclude.flatMap((prefix) => {
    const enc = encodePath(prefix).replace(/[*?[\\]/g, String.raw`\$&`);
    return [`/${enc}`, `/${enc}-*`];
  });
}

/** True when the home remap can't place this project: the mapper leaves the
 * name alone and it isn't under the encoded local home. */
export function isOutsideHome(name: string, localHome: string, mapper: PathMapper): boolean {
  if (mapper.remapDirname(name) !== name) return false;
  const home = encodePath(localHome);
  return !(name === home || name.startsWith(`${home}-`));
}

export class OutsideReport {
  validated = new Map<string, string>(); // name -> real path
  undetermined: string[] = []; // no parseable cwd
  ambiguous: string[] = []; // cwd doesn't match the name

  get any(): boolean {
    return this.validated.size > 0 || this.undetermined.length > 0 || this.ambiguous.length > 0;
  }

  get names(): string[] {
    return [...this.validated.keys(), ...this.undetermined, ...this.ambiguous].toSorted(cmp);
  }
}

export function findOutsideHome(
  projectsDir: string,
  localHome: string,
  mapper: PathMapper,
  only?: Set<string>,
  exclude: readonly string[] = [],
): OutsideReport {
  const report = new OutsideReport();
  for (const name of projectDirs(projectsDir)) {
    if (only ? !only.has(name) : isExcluded(name, exclude)) continue;
    if (!isOutsideHome(name, localHome, mapper)) continue;
    const [path, ambiguous] = recoverPath(join(projectsDir, name));
    if (path !== null) report.validated.set(name, path);
    else if (ambiguous) report.ambiguous.push(name);
    else report.undetermined.push(name);
  }
  return report;
}

function commonPath(paths: string[]): string {
  const split = paths.map((p) => p.split("/").filter(Boolean));
  const first = split[0] ?? [];
  let n = first.length;
  for (const parts of split) {
    let i = 0;
    while (i < n && i < parts.length && parts[i] === first[i]) i++;
    n = i;
  }
  return `/${first.slice(0, n).join("/")}`;
}

/** Common prefixes for mapping suggestions: group by the first two path
 * components (/mnt/c, /opt, ...), common path within a group. */
export function clusterPrefixes(paths: Iterable<string>): string[] {
  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const parts = p.split("/").filter(Boolean);
    const anchor = parts.length >= 2 ? `/${parts.slice(0, 2).join("/")}` : p;
    groups.set(anchor, [...(groups.get(anchor) ?? []), p]);
  }
  return [...groups.values()].map(commonPath).toSorted(cmp);
}

// ------------------------------------------------------------------ git

export type GitState = { path: string; dirty: boolean; ahead: number | null }; // null = no upstream

export function noteworthy(s: GitState): boolean {
  return s.dirty || s.ahead === null || s.ahead > 0;
}

function git(path: string, ...args: string[]) {
  return run(["git", "-C", path, ...args], { timeoutMs: 10_000 });
}

/** Dirty/ahead state of the repo at path; null when git is missing, the
 * path doesn't exist, or it isn't a work tree. */
export function gitState(path: string): GitState | null {
  if (!which("git") || !existsSync(path)) return null;
  const probe = git(path, "rev-parse", "--is-inside-work-tree");
  if (probe.code !== 0 || probe.stdout.trim() !== "true") return null;
  const status = git(path, "status", "--porcelain");
  const dirty = status.code === 0 && status.stdout.trim() !== "";
  const aheadRun = git(path, "rev-list", "--count", "@{u}..HEAD");
  const n = Number.parseInt(aheadRun.stdout.trim(), 10);
  return { path, dirty, ahead: aheadRun.code === 0 && Number.isFinite(n) ? n : null };
}

/** [project, state] for synced projects whose repos have work git hasn't
 * carried yet. Unrecoverable paths and non-repos are skipped silently. */
export function gitWarnings(projectsDir: string, only?: Set<string>, exclude: readonly string[] = []): Array<[string, GitState]> {
  const out: Array<[string, GitState]> = [];
  if (!which("git")) return out;
  for (const name of projectDirs(projectsDir)) {
    if (only ? !only.has(name) : isExcluded(name, exclude)) continue;
    const [path] = recoverPath(join(projectsDir, name));
    if (path === null) continue;
    const state = gitState(path);
    if (state && noteworthy(state)) out.push([name, state]);
  }
  return out;
}
