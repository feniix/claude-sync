/**
 * The merge into a session store: paths left alone, the mapping record,
 * the first-pull marker and backup.
 */

import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { projectsDir } from "./cache.ts";
import { hooks } from "./hooks.ts";
import { run } from "./proc.ts";
import { cmp, type PathMapper } from "./remap.ts";
import { SyncError } from "./scope.ts";
import { isDir, type Transport } from "./transport.ts";

const PULL_MARKER = ".claude-sync-pulled";
const HOP_PULL_MARKER = ".claude-hop-pulled"; // claude-hop's first pull counts too
export const PULL_LOCK = ".claude-sync-pull.lock";
const PULL_MAPPINGS = ".claude-sync-mappings.json";

/**
 * Paths the merge must leave alone, relative to staging. rsync never
 * deletes, but it replaces a path whose type differs (a local file where
 * the remote has a directory, or the reverse) even when the local side is
 * newer, and writes through a local symlink. Each such path once, at the
 * highest level it occurs.
 */
export function typeConflicts(staging: string, dest: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const entries = readdirSync(join(staging, rel), { withFileTypes: true }).toSorted((a, b) => cmp(a.name, b.name));
    for (const e of entries) {
      const sub = rel ? `${rel}/${e.name}` : e.name;
      let local: ReturnType<typeof lstatSync>;
      try {
        local = lstatSync(join(dest, sub));
      } catch {
        continue;
      }
      if (!local) continue;
      if (local.isSymbolicLink() || e.isDirectory() !== local.isDirectory()) out.push(sub);
      else if (e.isDirectory()) walk(sub);
    }
  };
  if (isDir(staging) && isDir(dest)) walk("");
  return out;
}

/** rsync reads a backslash as an escape once a pattern has a wildcard. */
const escapeGlob = (p: string) => p.replace(/[*?[\\]/g, String.raw`\$&`);

/** Anchored rsync exclude patterns for paths; null if there are none. */
export function excludeFile(paths: string[], directory: string): string | null {
  if (!paths.length) return null;
  const path = join(directory, "conflicts.exclude");
  writeFileSync(path, paths.map((p) => `/${escapeGlob(p)}\n`).join(""));
  return path;
}

/** Files a just-finished -u merge skipped because dst was newer: a dry run
 * without -u now transfers exactly those (everything else compares equal). */
export function skippedNewer(transport: Transport, src: string, dst: string, excludeFrom: string | null = null): string[] {
  const out: string[] = [];
  for (const line of transport.rsync(src, dst, { dryRun: true, newerWins: false, excludeFrom })) {
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (m && m[1]!.length >= 2 && m[1]![1] === "f") out.push(m[2]!);
  }
  return out;
}

export function mappingFingerprint(mapper: PathMapper): string {
  return createHash("sha256").update(JSON.stringify(mapper.pairs)).digest("hex");
}

function readJson(path: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * True when the last full pull from ``key`` used other mappings. A
 * remapped file keeps its size and mtime, so after a same-length mapping
 * change rsync -u would see nothing to update. No record counts as unchanged.
 */
export function mappingsChanged(localHome: string, key: string, fingerprint: string): boolean {
  const old = readJson(join(localHome, ".claude", PULL_MAPPINGS))[key];
  return typeof old === "string" && old !== fingerprint;
}

export function recordMappings(localHome: string, key: string, fingerprint: string): void {
  const path = join(localHome, ".claude", PULL_MAPPINGS);
  const seen = readJson(path);
  seen[key] = fingerprint;
  writeFileSync(`${path}.tmp`, `${JSON.stringify(seen, Object.keys(seen).toSorted(), 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export function markPulled(localHome: string): void {
  const claudeDir = join(localHome, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  closeSync(openSync(join(claudeDir, PULL_MARKER), "a"));
}

/** Whether a pull into this store would be its first into existing sessions. */
export function offersBackup(localHome: string): boolean {
  const claudeDir = join(localHome, ".claude");
  const dest = projectsDir(localHome);
  return (
    !existsSync(join(claudeDir, PULL_MARKER)) &&
    !existsSync(join(claudeDir, HOP_PULL_MARKER)) &&
    isDir(dest) &&
    readdirSync(dest).length > 0
  );
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function stamp(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

/** A tarball of the session store; never overwrites another backup. */
export function makeBackup(projects: string, localHome: string): string {
  const backups = join(localHome, ".claude", "backups");
  mkdirSync(backups, { recursive: true });
  const base = `claude-sync-projects-${stamp(hooks.now())}`;
  for (let n = 1; n < 1000; n++) {
    const path = join(backups, `${base}${n === 1 ? "" : `-${n}`}.tar.gz`);
    try {
      closeSync(openSync(path, "wx")); // reserve the name
    } catch {
      continue;
    }
    const r = run(["tar", "-czf", path, "-C", dirname(projects), basename(projects)]);
    if (r.code !== 0) {
      rmSync(path, { force: true });
      throw new SyncError(`backup failed: ${r.stderr.trim()}`);
    }
    return path;
  }
  throw new SyncError(`could not pick a backup name in ${backups}`);
}
