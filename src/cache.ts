/**
 * The pull cache: a per-remote mirror of the remote's sessions, so a full
 * pull transfers and remaps only what changed. Always safe to delete.
 */

import { createHash } from "node:crypto";
import { type BigIntStats, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Remote } from "./config.ts";
import { hooks } from "./hooks.ts";
import { type PathMapper, REMAP_FORMAT, type Wanted } from "./remap.ts";
import { type Defer, lock, SyncError, TEMP_PREFIX } from "./scope.ts";
import { isDir, type Transport } from "./transport.ts";

export function projectsDir(localHome: string): string {
  return join(localHome, ".claude", "projects");
}

/**
 * Where full pulls from a remote keep its sessions between runs. Keyed by
 * host and home, so renaming a remote keeps its cache and pointing it at
 * another machine never reuses the old one.
 */
export function pullCacheDir(remote: Remote, localHome: string, app = "claude-sync"): string {
  const env = process.env.XDG_CACHE_HOME ?? "";
  const base = isAbsolute(env) ? env : join(localHome, ".cache"); // XDG: ignore relative values
  const key = createHash("sha256").update(`${remote.host}\0${remote.home}`).digest("hex").slice(0, 12);
  const safe = (remote.host || "local").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(base, app, "pull", `${safe}-${key}`);
}

/** Whether two of ``paths`` differ only in case or Unicode form. */
export function clash(paths: Iterable<string>): boolean {
  const distinct = new Set(paths);
  const folded = new Set([...distinct].map((p) => p.normalize("NFD").toUpperCase().toLowerCase()));
  return folded.size < distinct.size;
}

function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realish(path: string): string {
  // resolve symlinks of the longest existing prefix
  let p = resolve(path);
  const rest: string[] = [];
  while (!existsSync(p)) {
    rest.unshift(basename(p));
    const parent = dirname(p);
    if (parent === p) break;
    p = parent;
  }
  try {
    return join(realpathSync(p), ...rest);
  } catch {
    return join(p, ...rest);
  }
}

function walkRelative(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      out.push(relative(root, p));
      if (e.isDirectory()) walk(p);
    }
  };
  if (isDir(root)) walk(root);
  return out;
}

/**
 * Lock and return the pull cache for a remote, or null when its filesystem
 * can't hold the remote's tree: a --delete mirror of names that differ only
 * in case would keep dropping one side's files.
 */
export function openCache(defer: Defer, remote: Remote, localHome: string, transport: Transport, mapper: PathMapper): string | null {
  const cache = pullCacheDir(remote, localHome);
  mkdirSync(dirname(dirname(cache)), { recursive: true, mode: 0o700 });
  mkdirSync(cache, { recursive: true });
  const raw = realish(join(cache, "raw"));
  const live = realish(projectsDir(localHome));
  if (within(raw, live) || within(live, raw)) {
    throw new SyncError(`the pull cache ${cache} overlaps the session store ${projectsDir(localHome)}`);
  }
  lock(join(cache, "lock"), `another pull is using ${cache}; wait for it`, defer);
  for (const e of readdirSync(cache)) {
    if (e.startsWith(TEMP_PREFIX)) rmSync(join(cache, e), { recursive: true, force: true }); // interrupted pull
  }
  if (hooks.folds(cache)) {
    const rawDir = join(cache, "raw");
    const paths = [...transport.listProjects(), ...walkRelative(rawDir)]; // an old spelling on disk counts
    const mapped = (p: string) => {
      const i = p.indexOf("/");
      return i < 0 ? mapper.remapDirname(p) : mapper.remapDirname(p.slice(0, i)) + p.slice(i);
    };
    if (clash(paths) || clash(paths.map(mapped))) {
      rmSync(rawDir, { recursive: true, force: true });
      return null;
    }
  }
  return cache;
}

type FileRecord = Record<string, [number, string]>;
type MergedRecord = { mapper: unknown; files: FileRecord };

function readMerged(record: string, fingerprint: string): FileRecord | null {
  try {
    const state = JSON.parse(readFileSync(record, "utf8")) as MergedRecord;
    if (JSON.stringify(state.mapper) === fingerprint && state.files && typeof state.files === "object") return state.files;
  } catch {
    // no usable record: stage everything
  }
  return null;
}

/**
 * Which cached files a pull has to stage, and how to record a merge.
 *
 * Staging everything and letting rsync -u pick is always right, just
 * slow. A file is left out only when rsync would skip it anyway: the local
 * copy is newer (to the second, as rsync compares), or it has the same
 * mtime and the cached file and the mappings are what the last completed
 * merge saw, so the local copy already is its remapped form.
 */
export function mergeFilter(
  cache: string,
  mapper: PathMapper,
  raw: string,
  staging: string,
  dest: string,
  verbose: boolean,
): { wanted: Wanted; save: () => void } {
  const record = join(cache, "merged.json");
  const fingerprint = JSON.stringify({ format: REMAP_FORMAT, pairs: mapper.pairs });
  const merged = readMerged(record, fingerprint);
  const seen: FileRecord = {};
  const wanted: Wanted = (src, out) => {
    const s = statSync(src, { bigint: true });
    const rel = relative(raw, src);
    const entry: [number, string] = [Number(s.size), String(s.mtimeNs)];
    seen[rel] = entry;
    if (merged === null) return true;
    let d: BigIntStats;
    try {
      d = lstatSync(join(dest, relative(staging, out)), { bigint: true });
    } catch {
      return true;
    }
    if (!d?.isFile()) return true;
    const ours = d.mtimeNs / 1_000_000_000n;
    const theirs = s.mtimeNs / 1_000_000_000n;
    if (ours > theirs) return verbose; // rsync -u keeps the local copy; staged only to list it
    const prev = merged[rel];
    return ours < theirs || !prev || prev[0] !== entry[0] || prev[1] !== entry[1];
  };
  const observed: Wanted = (src, out) => {
    const want = wanted(src, out);
    if (want) hooks.staged(relative(raw, src));
    return want;
  };
  const save = () => {
    const tmp = `${record}.tmp`;
    writeFileSync(tmp, JSON.stringify({ mapper: JSON.parse(fingerprint), files: seen }));
    renameSync(tmp, record);
  };
  return { wanted: observed, save };
}
