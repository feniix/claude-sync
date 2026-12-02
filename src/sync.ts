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
 * - A project the mappings would bring back under another path stops the
 *   push or pull before anything moves.
 */

import { mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type Config, mergedMappings, type Remote, resolveRemote } from "./config.ts";
import { mergeFilter, openCache, projectsDir } from "./cache.ts";
import { type ExtrasResult, type Log, pullExtras, pushExtras } from "./extras.ts";
import type { HistoryResult } from "./history.ts";
import { hooks } from "./hooks.ts";
import {
  excludeFile,
  makeBackup,
  mappingFingerprint,
  mappingsChanged,
  markPulled,
  offersBackup,
  PULL_LOCK,
  recordMappings,
  skippedNewer,
  typeConflicts,
} from "./merge.ts";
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
import { cmp, PathMapper, remapTree } from "./remap.ts";
import { type Defer, lock, SyncError, tempDir, withScope } from "./scope.ts";
import { resolveProjects, unknownProjectsError } from "./selectors.ts";
import { isDir, remotePathProblem, Transport } from "./transport.ts";

export { clash, pullCacheDir } from "./cache.ts";
export { claudeRunning, hooks, isClaudeProcess } from "./hooks.ts";
export { makeBackup, offersBackup, typeConflicts } from "./merge.ts";
export { SyncError, TEMP_PREFIX } from "./scope.ts";
export { closeMatch, resolveProjects } from "./selectors.ts";

/** The remote to sync with, refused when its home can't go to rsync as is. */
function usableRemote(cfg: Config, name: string | null | undefined): Remote {
  const remote = resolveRemote(cfg, name);
  const problem = remote.host ? remotePathProblem(remote.home) : null;
  if (problem) throw new SyncError(`${remote.name}: ${problem}`);
  return remote;
}

export const RUNNING_MSG =
  "Claude Code appears to be running — it flushes sessions to disk on exit, " +
  "so the latest work would be missed. Quit it first, or pass --force.";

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
  promptHistory: HistoryResult | null = null; // what its merge did; null when not merged
  promptHistoryError: string | null = null; // its merge failed; the sessions still went through
  git: Array<[string, GitState]> = []; // advisory

  constructor(
    readonly changes: string[],
    readonly dryRun: boolean,
  ) {
    this.summary = summarizeChanges(changes);
  }

  /** Take the prompt history outcome of a push or pull's extras. */
  withPromptHistory(extras: Omit<ExtrasResult, "changes"> | null): this {
    this.promptHistory = extras?.promptHistory ?? null;
    this.promptHistoryError = extras?.promptHistoryError ?? null;
    return this;
  }

  get totalFiles(): number {
    let n = 0;
    for (const s of this.summary.values()) n += s.new + s.updated;
    return n;
  }
}

const noop: Log = () => {};

function outsideHomeError(report: OutsideReport, remote: Remote, localHome: string, pulling: boolean): SyncError {
  const verb = pulling ? "pull" : "push";
  const lines = [
    `${report.names.length} project(s) are outside the home directory — the generic home remap can't place them for ${JSON.stringify(remote.name)}:`,
  ];
  for (const name of [...report.validated.keys()].toSorted(cmp)) lines.push(`  ${name}`);
  for (const name of report.undetermined) lines.push(`  ${name}  (path could not be determined)`);
  for (const name of report.ambiguous) lines.push(`  ${name}  (session cwd doesn't match the directory name — resolve manually)`);
  if (report.validated.size) {
    lines.push("", "add a mapping, e.g.:", "", `[remotes.${remote.name}.mappings]`);
    for (const prefix of clusterPrefixes(report.validated.values())) {
      const base = basename(prefix);
      if (pulling) lines.push(`"${localHome.replace(/\/+$/, "")}/${base}" = "${prefix}"`);
      else lines.push(`"${prefix}" = "${remote.home.replace(/\/+$/, "")}/${base}"`);
    }
    lines.push("");
  }
  lines.push(`or re-run with --force to ${verb} them unchanged.`);
  return new SyncError(lines.join("\n"));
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

/** The local projects a push covers: the selection, or all but [sync] exclude
 * (a selection wins over exclude). */
function pushProjects(cfg: Config, src: string, projects: string[] | null | undefined): Set<string> {
  const known = projectDirs(src);
  if (!projects?.length) return new Set(known.filter((n) => !isExcluded(n, cfg.exclude)));
  const only = new Set(resolveProjects(projects));
  const missing = [...only].filter((n) => !known.includes(n)).toSorted(cmp);
  if (missing.length) throw unknownProjectsError(missing, new Set(known));
  return only;
}

/** Stop if any of ``names`` would come back from the other side under
 * another path: two paths would share one project there. */
function refuseAmbiguous(names: Iterable<string>, mapper: PathMapper, remote: Remote, verb: string): void {
  const problems = [...names].toSorted(cmp).flatMap((n) => mapper.roundTripProblem(n) ?? []);
  if (!problems.length) return;
  throw new SyncError(
    [
      `${problems.length} project(s) would come back from ${JSON.stringify(remote.name)} under another path, so nothing was ${verb === "push" ? "pushed" : "pulled"}:`,
      ...problems.map((p) => `  ${p}`),
      "Two paths reach the same place there: give each its own target under [mappings] (claude-sync status marks them).",
    ].join("\n"),
  );
}

/** Remap local sessions into a staging dir and merge them onto the remote. */
export function push(cfg: Config, o: PushOptions = {}): SyncReport {
  const target = usableRemote(cfg, o.remote);
  const localHome = o.localHome ?? homedir();
  const log = o.log ?? noop;
  const src = projectsDir(localHome);
  if (!isDir(src) || readdirSync(src).length === 0) throw new SyncError(`no local sessions at ${src}`);
  const selected = Boolean(o.projects?.length);
  const only = pushProjects(cfg, src, o.projects);
  if (!o.force && hooks.claudeRunning()) throw new SyncError(RUNNING_MSG);
  const mapper = PathMapper.forPush(localHome, target.home, mergedMappings(cfg, target.name));
  refuseAmbiguous(only, mapper, target, "push");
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
    const extras = selected ? null : pushExtras({ cfg, t: transport, localHome, mapper, tmp, dryRun: Boolean(o.dryRun), log });
    changes.push(...(extras?.changes ?? []));
    const r = new SyncReport(changes, Boolean(o.dryRun)).withPromptHistory(extras);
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

type PullRun = {
  cfg: Config;
  o: PullOptions;
  target: Remote;
  localHome: string;
  dest: string;
  transport: Transport;
  mapper: PathMapper;
  remoteNames: string[] | null; // null: everything
  dryRun: boolean;
  log: Log;
};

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
  const target = usableRemote(cfg, o.remote);
  const mappings = mergedMappings(cfg, target.name);
  const localHome = o.localHome ?? homedir();
  if (!o.force && hooks.claudeRunning()) throw new SyncError(RUNNING_MSG);
  const transport = new Transport(target.host, target.home);
  const remoteNames = selectRemote(transport, PathMapper.forPush(localHome, target.home, mappings), o.projects, target);
  const mapper = PathMapper.forPull(localHome, target.home, mappings);
  const dest = projectsDir(localHome);
  const run: PullRun = { cfg, o, target, localHome, dest, transport, mapper, remoteNames, dryRun: Boolean(o.dryRun), log: o.log ?? noop };
  return withScope((defer) => pullScoped(run, defer));
}

/** The remote names a selection covers, or null for everything. */
function selectRemote(transport: Transport, pushMapper: PathMapper, projects: string[] | null | undefined, target: Remote): string[] | null {
  if (!projects?.length) {
    if (!transport.remoteProjectsExists()) throw new SyncError(`no sessions on the remote (${transport.remoteProjects} is missing)`);
    return null;
  }
  const local = resolveProjects(projects);
  refuseAmbiguous(local, pushMapper, target, "pull"); // the remote's copy belongs to another local path
  const names = [...new Set(local.map((n) => pushMapper.remapDirname(n)))];
  const missing = names.filter((n) => !transport.remoteExists(`${transport.remoteProjects}/${n}`));
  if (missing.length) throw new SyncError(`not found on the remote: ${missing.join(", ")}`);
  return names;
}

function pullScoped(r: PullRun, defer: Defer): SyncReport {
  if (!r.dryRun) {
    lock(join(r.localHome, ".claude", PULL_LOCK), `another claude-sync pull is writing to ${r.dest} — wait for it to finish`, defer);
  }
  const useCache = (r.o.useCache ?? true) && r.remoteNames === null;
  const cache = useCache ? openCache(defer, r.target, r.localHome, r.transport, r.mapper) : null;
  const tmp = tempDir(defer, cache ?? undefined);
  const raw = cache ? join(cache, "raw") : join(tmp, "raw");
  const staging = join(tmp, "projects");
  fetchRemote(r, raw, cache !== null);
  // a selection wins over [sync] exclude; otherwise the fetch already left them out
  const exclude = r.remoteNames === null ? r.cfg.exclude : [];
  const only = new Set(projectDirs(raw).filter((n) => !isExcluded(n, exclude)));
  refuseAmbiguous(only, r.mapper, r.target, "pull");
  if (!r.o.force) {
    const outside = findOutsideHome(raw, r.localHome, r.mapper, undefined, exclude);
    if (outside.any) throw outsideHomeError(outside, r.target, r.localHome, true);
  }
  r.log("remapping paths…");
  const filter = cache ? mergeFilter(cache, r.mapper, raw, staging, r.dest, Boolean(r.o.verbose)) : null;
  remapTree(raw, staging, r.mapper, { wanted: filter?.wanted, only });
  return mergeStaging(r, staging, tmp, () => filter?.save());
}

function fetchRemote(r: PullRun, raw: string, mirror: boolean): void {
  const t = r.transport;
  mkdirSync(raw, { recursive: true });
  r.log("fetching remote sessions…");
  if (r.remoteNames === null) {
    t.rsync(`${t.remoteProjectsArg}/`, `${raw}/`, { mirror, excludes: excludePatterns(r.cfg.exclude) });
    return;
  }
  for (const name of r.remoteNames) {
    const project = join(raw, name);
    mkdirSync(project, { recursive: true });
    t.rsync(`${t.remoteArg(`${t.remoteProjects}/${name}`)}/`, `${project}/`);
  }
}

/** The first-pull backup, if wanted, and a last check for Claude Code. */
function readyToMerge(r: PullRun): string | null {
  if (r.dryRun) return null;
  const backup = r.o.backup && offersBackup(r.localHome) ? backUp(r) : null;
  // Claude Code may have started during the fetch or the backup
  if (!r.o.force && hooks.claudeRunning()) throw new SyncError(RUNNING_MSG);
  mkdirSync(r.dest, { recursive: true });
  return backup;
}

/** Last checks, then merge staging into the store and record the pull. */
function mergeStaging(r: PullRun, staging: string, tmp: string, saveFilter: () => void): SyncReport {
  const full = r.remoteNames === null;
  const backup = readyToMerge(r);
  const conflicts = typeConflicts(staging, r.dest);
  const excludes = excludeFile(conflicts, tmp);
  const mappingKey = `${r.target.host}:${r.target.home}`;
  const fingerprint = mappingFingerprint(r.mapper);
  const recheck = mappingsChanged(r.localHome, mappingKey, fingerprint);
  if (recheck) r.log("mappings changed since the last pull — comparing contents…");
  r.log("merging into local sessions…");
  const changes = r.transport.rsync(`${staging}/`, `${r.dest}/`, { dryRun: r.dryRun, excludeFrom: excludes, checksum: recheck });
  const skipped = r.o.verbose && !r.dryRun ? skippedNewer(r.transport, `${staging}/`, `${r.dest}/`, excludes) : [];
  let extras = null;
  if (full) {
    const { cfg, transport: t, localHome, mapper, dryRun, log } = r;
    extras = pullExtras({ cfg, t, localHome, mapper, tmp, dryRun, log });
    changes.push(...extras.changes);
  }
  if (!r.dryRun) {
    saveFilter();
    markPulled(r.localHome);
    if (full) recordMappings(r.localHome, mappingKey, fingerprint); // a selection settles nothing else
  }
  const report = new SyncReport(changes, r.dryRun).withPromptHistory(extras);
  report.backup = backup;
  report.skipped = skipped;
  report.conflicts = conflicts;
  return report;
}

function backUp(r: PullRun): string {
  r.log("backing up local sessions…");
  return makeBackup(r.dest, r.localHome);
}
