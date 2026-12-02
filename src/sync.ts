/**
 * Push/pull orchestration and the safety invariants.
 *
 * - ~/.claude/projects is never changed in place: remapping happens in a
 *   staging dir, and the only writes to real session dirs go through
 *   rsync -u (newer file wins, never deletes). The pull cache, a private
 *   copy of the remote's sessions, is the only thing mirrored with --delete.
 * - Refuse to sync while Claude Code is running (it flushes sessions on
 *   exit), unless force. A pull checks again right before it merges.
 * - The first pull into existing local sessions offers a tarball backup.
 * - One pull at a time writes to a session store (a lock in ~/.claude).
 * - A pull leaves alone, and reports, any path whose type differs locally.
 */

import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { type Config, mergedMappings, type Remote, resolveRemote } from "./config.ts";
import { tryLock } from "./libc.ts";
import { run } from "./proc.ts";
import {
  clusterPrefixes,
  excludePatterns,
  findOutsideHome,
  isExcluded,
  type GitState,
  gitWarnings,
  type OutsideReport,
  projectDirs,
} from "./projects.ts";
import { cmp, encodePath, PathMapper, REMAP_FORMAT, remapFile, remapTree, type Wanted } from "./remap.ts";
import { isDir, Transport } from "./transport.ts";

const PULL_MARKER = ".claude-sync-pulled";
const HOP_PULL_MARKER = ".claude-hop-pulled"; // claude-hop's first pull counts too
const PULL_LOCK = ".claude-sync-pull.lock";
const PULL_MAPPINGS = ".claude-sync-mappings.json";
export const TEMP_PREFIX = "claude-sync-";

export const RUNNING_MSG =
  "Claude Code appears to be running — it flushes sessions to disk on exit, " +
  "so the latest work would be missed. Quit it first, or pass --force.";

export class SyncError extends Error {}

/** Best-effort check for a running `claude` CLI process. ps, not pgrep:
 * pgrep sees no processes at all inside some macOS sandboxes. */
export function claudeRunning(): boolean {
  const r = run(["ps", "-axo", "args="]);
  if (r.missing || r.code !== 0) return false;
  return isClaudeProcess(r.stdout);
}

export function isClaudeProcess(psArgs: string): boolean {
  return psArgs.split("\n").some((line) => /(^|\/)claude(\s|$)/.test(line.trim()));
}

/** Seams for tests. */
export const hooks = {
  claudeRunning,
  now: () => new Date(),
  folds: (dir: string) => folds(dir),
  staged: (_rel: string) => {}, // a cached file the pull decided to remap
};

export type ChangeSummary = { new: number; updated: number };

/** Group rsync itemized file changes by top-level project directory. */
export function summarizeChanges(changes: string[]): Map<string, ChangeSummary> {
  const out = new Map<string, ChangeSummary>();
  for (const line of changes) {
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const [, flags, path] = m as unknown as [string, string, string];
    if (flags.length < 2 || flags[1] !== "f") continue; // files only
    const project = path.split("/", 1)[0]!;
    const s = out.get(project) ?? { new: 0, updated: 0 };
    if (flags.includes("+")) s.new++;
    else s.updated++;
    out.set(project, s);
  }
  return out;
}

export class SyncReport {
  readonly summary: Map<string, ChangeSummary>;
  backup: string | null = null;
  skipped: string[] = []; // destination was newer (--verbose)
  conflicts: string[] = []; // left alone: type differs locally
  git: Array<[string, GitState]> = []; // advisory

  constructor(
    readonly changes: string[],
    readonly dryRun: boolean,
  ) {
    this.summary = summarizeChanges(changes);
  }

  get totalFiles(): number {
    let n = 0;
    for (const s of this.summary.values()) n += s.new + s.updated;
    return n;
  }
}

type Log = (msg: string) => void;
const noop: Log = () => {};

/** Temp dirs and locks to drop if the process is interrupted. */
const cleanups = new Set<() => void>();
let handlersInstalled = false;

function installSignalHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      for (const c of [...cleanups].reverse()) {
        try {
          c();
        } catch {
          // keep going
        }
      }
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}

/** Run fn with resources released in reverse order, also on a signal. */
function withScope<T>(fn: (defer: (c: () => void) => void) => T): T {
  installSignalHandlers();
  const mine: Array<() => void> = [];
  const defer = (c: () => void) => {
    mine.push(c);
    cleanups.add(c);
  };
  try {
    return fn(defer);
  } finally {
    for (const c of mine.reverse()) {
      cleanups.delete(c);
      c();
    }
  }
}

function tempDir(defer: (c: () => void) => void, parent = tmpdir()): string {
  const dir = mkdtempSync(join(parent, TEMP_PREFIX));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function projectsDir(localHome: string): string {
  return join(localHome, ".claude", "projects");
}

/**
 * Where full pulls from a remote keep its sessions between runs. Keyed by
 * host and home, so renaming a remote keeps its cache and pointing it at
 * another machine never reuses the old one. Always safe to delete.
 */
export function pullCacheDir(remote: Remote, localHome: string, app = "claude-sync"): string {
  const env = process.env.XDG_CACHE_HOME ?? "";
  const base = isAbsolute(env) ? env : join(localHome, ".cache"); // XDG: ignore relative values
  const key = createHash("sha256").update(`${remote.host}\0${remote.home}`).digest("hex").slice(0, 12);
  const safe = (remote.host || "local").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(base, app, "pull", `${safe}-${key}`);
}

function lock(path: string, message: string, defer: (c: () => void) => void): void {
  mkdirSync(dirname(path), { recursive: true });
  const release = tryLock(path);
  if (release === null) throw new SyncError(message);
  defer(release);
}

/** Whether names in ``directory`` that differ only in case collide. */
function folds(directory: string): boolean {
  const probe = join(directory, `Case-Probe-${process.pid}-${Date.now()}`);
  closeSync(openSync(probe, "wx"));
  try {
    return existsSync(join(directory, swapCase(basename(probe))));
  } finally {
    rmSync(probe, { force: true });
  }
}

function swapCase(s: string): string {
  return [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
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
function openCache(
  defer: (c: () => void) => void,
  remote: Remote,
  localHome: string,
  transport: Transport,
  mapper: PathMapper,
): string | null {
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

type MergedRecord = { mapper: unknown; files: Record<string, [number, string]> };

/**
 * Which cached files a pull has to stage, and how to record a merge.
 *
 * Staging everything and letting rsync -u pick is always right, just
 * slow. A file is left out only when rsync would skip it anyway: the local
 * copy is newer (to the second, as rsync compares), or it has the same
 * mtime and the cached file and the mappings are what the last completed
 * merge saw, so the local copy already is its remapped form.
 */
function mergeFilter(
  cache: string,
  mapper: PathMapper,
  raw: string,
  staging: string,
  dest: string,
  verbose: boolean,
): { wanted: Wanted; save: () => void } {
  const record = join(cache, "merged.json");
  const fingerprint = JSON.stringify({ format: REMAP_FORMAT, pairs: mapper.pairs });
  let merged: Record<string, [number, string]> | null = null;
  try {
    const state = JSON.parse(readFileSync(record, "utf8")) as MergedRecord;
    if (JSON.stringify(state.mapper) === fingerprint && state.files && typeof state.files === "object") {
      merged = state.files;
    }
  } catch {
    // no usable record: stage everything
  }
  const seen: Record<string, [number, string]> = {};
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
    if (!d || !d.isFile()) return true;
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

function outsideHomeError(report: OutsideReport, remote: Remote, localHome: string, pull: boolean): SyncError {
  const verb = pull ? "pull" : "push";
  const lines = [
    `${report.names.length} project(s) are outside the home directory — the generic home remap can't place them for ${JSON.stringify(remote.name)}:`,
  ];
  for (const name of [...report.validated.keys()].sort(cmp)) lines.push(`  ${name}`);
  for (const name of report.undetermined) lines.push(`  ${name}  (path could not be determined)`);
  for (const name of report.ambiguous) lines.push(`  ${name}  (session cwd doesn't match the directory name — resolve manually)`);
  if (report.validated.size) {
    lines.push("", "add a mapping, e.g.:", "", `[remotes.${remote.name}.mappings]`);
    for (const prefix of clusterPrefixes(report.validated.values())) {
      const base = basename(prefix);
      if (pull) lines.push(`"${localHome.replace(/\/+$/, "")}/${base}" = "${prefix}"`);
      else lines.push(`"${prefix}" = "${remote.home.replace(/\/+$/, "")}/${base}"`);
    }
    lines.push("");
  }
  lines.push(`or re-run with --force to ${verb} them unchanged.`);
  return new SyncError(lines.join("\n"));
}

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
    const entries = readdirSync(join(staging, rel), { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name));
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

/** Anchored rsync exclude patterns for paths; null if there are none. */
function excludeFile(paths: string[], directory: string): string | null {
  if (!paths.length) return null;
  const path = join(directory, "conflicts.exclude");
  // rsync reads a backslash as an escape once a pattern has a wildcard
  writeFileSync(path, paths.map((p) => `/${p.replace(/[*?[\\]/g, "\\$&")}\n`).join(""));
  return path;
}

/** Files a just-finished -u merge skipped because dst was newer: a dry run
 * without -u now transfers exactly those (everything else compares equal). */
function skippedNewer(transport: Transport, src: string, dst: string, excludeFrom: string | null = null): string[] {
  const out: string[] = [];
  for (const line of transport.rsync(src, dst, { dryRun: true, newerWins: false, excludeFrom })) {
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (m && m[1]!.length >= 2 && m[1]![1] === "f") out.push(m[2]!);
  }
  return out;
}

function mappingFingerprint(mapper: PathMapper): string {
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
function mappingsChanged(localHome: string, key: string, fingerprint: string): boolean {
  const old = readJson(join(localHome, ".claude", PULL_MAPPINGS))[key];
  return typeof old === "string" && old !== fingerprint;
}

function recordMappings(localHome: string, key: string, fingerprint: string): void {
  const path = join(localHome, ".claude", PULL_MAPPINGS);
  const seen = readJson(path);
  seen[key] = fingerprint;
  writeFileSync(`${path}.tmp`, `${JSON.stringify(seen, Object.keys(seen).sort(), 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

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

function unknownProjectsError(missing: string[], known: Set<string>): SyncError {
  const parts = missing.map((n) => {
    const close = closeMatch(n, known);
    return close ? `${n} (did you mean ${close}?)` : n;
  });
  return new SyncError(`unknown local project(s): ${parts.join("; ")} — run claude-sync status for the list`);
}

export type PushOptions = {
  remote?: string | null;
  localHome?: string;
  projects?: string[] | null;
  dryRun?: boolean;
  force?: boolean;
  verbose?: boolean;
  checkGit?: boolean;
  log?: Log;
};

/** Remap local sessions into a staging dir and merge them onto the remote. */
export function push(cfg: Config, o: PushOptions = {}): SyncReport {
  const target = resolveRemote(cfg, o.remote);
  const localHome = o.localHome ?? homedir();
  const log = o.log ?? noop;
  const src = projectsDir(localHome);
  if (!isDir(src) || readdirSync(src).length === 0) throw new SyncError(`no local sessions at ${src}`);
  const known = projectDirs(src);
  let only: Set<string>; // a selection wins over [sync] exclude
  const selected = Boolean(o.projects?.length);
  if (selected) {
    only = new Set(resolveProjects(o.projects!));
    const missing = [...only].filter((n) => !known.includes(n)).sort(cmp);
    if (missing.length) throw unknownProjectsError(missing, new Set(known));
  } else {
    only = new Set(known.filter((n) => !isExcluded(n, cfg.exclude)));
  }
  if (!o.force && hooks.claudeRunning()) throw new SyncError(RUNNING_MSG);
  const mapper = PathMapper.forPush(localHome, target.home, mergedMappings(cfg, target.name));
  if (!o.force) {
    const outside = findOutsideHome(src, localHome, mapper, only);
    if (outside.any) throw outsideHomeError(outside, target, localHome, false);
  }
  const transport = new Transport(target.host, target.home);
  const report = withScope((defer) => {
    const tmp = tempDir(defer);
    const staging = join(tmp, "projects");
    log("remapping sessions into staging…");
    remapTree(src, staging, mapper, { only });
    if (!o.dryRun) transport.ensureRemoteProjects();
    log("syncing to remote…");
    const dst = `${transport.remoteProjectsArg}/`;
    const changes = transport.rsync(`${staging}/`, dst, { dryRun: o.dryRun });
    const skipped = o.verbose && !o.dryRun ? skippedNewer(transport, `${staging}/`, dst) : [];
    if (!selected) changes.push(...pushExtras(cfg, transport, localHome, mapper, tmp, Boolean(o.dryRun), log));
    const r = new SyncReport(changes, Boolean(o.dryRun));
    r.skipped = skipped;
    return r;
  });
  if (o.checkGit && !o.dryRun) report.git = gitWarnings(src, only);
  return report;
}

export type PullOptions = Omit<PushOptions, "checkGit"> & {
  useCache?: boolean;
  /** Back up the session store first, if this is the first pull into it
   * (see offersBackup). Ask before the pull starts, not minutes into it. */
  backup?: boolean;
};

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

/**
 * Fetch remote sessions, remap them for this machine, and merge them in.
 *
 * ``projects`` limits the pull to the selected projects, named by their
 * local path or encoded name: the selector is translated through the
 * mappings and matched against the remote's list, so a project that doesn't
 * exist locally yet is valid. The [sync] extras are skipped then.
 *
 * A pull of everything keeps the fetched sessions in a per-remote cache,
 * so the next one transfers and remaps only what changed; useCache=false, a
 * selection, or a cache that can't hold the remote's tree mean a full
 * fetch into a temp dir. A dry run updates the cache too, never the store.
 */
export function pull(cfg: Config, o: PullOptions = {}): SyncReport {
  const target = resolveRemote(cfg, o.remote);
  const mappings = mergedMappings(cfg, target.name);
  const localHome = o.localHome ?? homedir();
  const log = o.log ?? noop;
  const dryRun = Boolean(o.dryRun);
  const dest = projectsDir(localHome);
  if (!o.force && hooks.claudeRunning()) throw new SyncError(RUNNING_MSG);
  const transport = new Transport(target.host, target.home);
  let remoteNames: string[] | null = null;
  if (o.projects?.length) {
    const pushMapper = PathMapper.forPush(localHome, target.home, mappings);
    remoteNames = [...new Set(resolveProjects(o.projects).map((n) => pushMapper.remapDirname(n)))];
    const missing = remoteNames.filter((n) => !transport.remoteExists(`${transport.remoteProjects}/${n}`));
    if (missing.length) throw new SyncError(`not found on the remote: ${missing.join(", ")}`);
  } else if (!transport.remoteProjectsExists()) {
    throw new SyncError(`no sessions on the remote (${transport.remoteProjects} is missing)`);
  }
  const mapper = PathMapper.forPull(localHome, target.home, mappings);

  return withScope((defer) => {
    if (!dryRun) {
      lock(
        join(localHome, ".claude", PULL_LOCK),
        `another claude-sync pull is writing to ${dest} — wait for it to finish`,
        defer,
      );
    }
    const cache = (o.useCache ?? true) && remoteNames === null ? openCache(defer, target, localHome, transport, mapper) : null;
    const tmp = tempDir(defer, cache ?? undefined);
    const raw = cache ? join(cache, "raw") : join(tmp, "raw");
    const staging = join(tmp, "projects");
    mkdirSync(raw, { recursive: true });
    log("fetching remote sessions…");
    if (remoteNames === null) {
      transport.rsync(`${transport.remoteProjectsArg}/`, `${raw}/`, {
        mirror: cache !== null,
        excludes: excludePatterns(cfg.exclude),
      });
    } else {
      for (const name of remoteNames) {
        const project = join(raw, name);
        mkdirSync(project, { recursive: true });
        transport.rsync(`${transport.remoteArg(`${transport.remoteProjects}/${name}`)}/`, `${project}/`);
      }
    }
    // a selection wins over [sync] exclude; otherwise the fetch already left them out
    const exclude = remoteNames === null ? cfg.exclude : [];
    if (!o.force) {
      const outside = findOutsideHome(raw, localHome, mapper, undefined, exclude);
      if (outside.any) throw outsideHomeError(outside, target, localHome, true);
    }
    log("remapping paths…");
    const filter = cache ? mergeFilter(cache, mapper, raw, staging, dest, Boolean(o.verbose)) : null;
    const only = new Set(projectDirs(raw).filter((n) => !isExcluded(n, exclude)));
    remapTree(raw, staging, mapper, { wanted: filter?.wanted, only });

    const claudeDir = join(localHome, ".claude");
    const marker = join(claudeDir, PULL_MARKER);
    let backup: string | null = null;
    if (!dryRun && o.backup && offersBackup(localHome)) {
      log("backing up local sessions…");
      backup = makeBackup(dest, localHome);
    }
    if (!dryRun) {
      // Claude Code may have started during the fetch or the backup
      if (!o.force && hooks.claudeRunning()) throw new SyncError(RUNNING_MSG);
      mkdirSync(dest, { recursive: true });
    }
    const conflicts = typeConflicts(staging, dest);
    const excludes = excludeFile(conflicts, tmp);
    const mappingKey = `${target.host}:${target.home}`;
    const fingerprint = mappingFingerprint(mapper);
    const recheck = mappingsChanged(localHome, mappingKey, fingerprint);
    if (recheck) log("mappings changed since the last pull — comparing contents…");
    log("merging into local sessions…");
    const changes = transport.rsync(`${staging}/`, `${dest}/`, { dryRun, excludeFrom: excludes, checksum: recheck });
    const skipped = o.verbose && !dryRun ? skippedNewer(transport, `${staging}/`, `${dest}/`, excludes) : [];
    if (remoteNames === null) changes.push(...pullExtras(cfg, transport, localHome, mapper, tmp, dryRun, log));
    if (!dryRun) {
      filter?.save();
      mkdirSync(claudeDir, { recursive: true });
      closeSync(openSync(marker, "a"));
      if (remoteNames === null) recordMappings(localHome, mappingKey, fingerprint); // a selection settles nothing else
    }
    const report = new SyncReport(changes, dryRun);
    report.backup = backup;
    report.skipped = skipped;
    report.conflicts = conflicts;
    return report;
  });
}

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

/** Optional [sync] items: history (remapped), agents and skills (verbatim). */
function pushExtras(cfg: Config, t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean, log: Log): string[] {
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

function pullExtras(cfg: Config, t: Transport, localHome: string, mapper: PathMapper, tmp: string, dryRun: boolean, log: Log): string[] {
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

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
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
