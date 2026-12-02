/**
 * Environment checks for `claude-sync doctor`. Each returns ok/warn/fail
 * with a detail line; a broken config fails its own check and the remote
 * checks are skipped.
 */

import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Config, ConfigError, load, mergedMappings, type Remote, resolveRemote } from "./config.ts";
import { run, which } from "./proc.ts";
import { findOutsideHome, gitWarnings, projectDirs, sessionFiles } from "./projects.ts";
import { PathMapper } from "./remap.ts";
import { hooks, pullCacheDir, TEMP_PREFIX } from "./sync.ts";
import { isDir, PROBE_OK, probeSsh, remotePathProblem, shellQuote, Transport } from "./transport.ts";

export type Status = "ok" | "warn" | "fail";
export type Check = { name: string; status: Status; detail: string };

const MAX_SKEW_SECONDS = 30;

export function runChecks(configPath: string | undefined, localHome: string, remoteName?: string): Check[] {
  const checks: Check[] = [];
  const add = (name: string, status: Status, detail: string) => checks.push({ name, status, detail });
  const cfg = checkConfig(add, configPath);
  checkLocalSessions(add, localHome);
  checkLocalRsync(add);
  if (cfg) {
    let targets: Remote[] = [];
    if (remoteName !== undefined) targets = [resolveRemote(cfg, remoteName)];
    else if (cfg.remotes.size === 0) add("remotes", "warn", "no remotes configured — run: claude-sync init");
    else targets = [...cfg.remotes.values()];
    const many = targets.length > 1;
    for (const remote of targets) {
      const suffix = many ? ` (${remote.name})` : "";
      checkMappings(add, cfg, remote, localHome, suffix);
      checkProjectCoverage(add, cfg, remote, localHome, suffix);
      checkRemote(add, remote, suffix);
      checkCache(add, remote, localHome, suffix);
    }
  }
  checkGitState(add, localHome);
  checkOtherStores(add, localHome);
  if (hooks.claudeRunning()) add("claude code", "warn", "appears to be running — sessions flush to disk only on exit");
  else add("claude code", "ok", "not running");
  checkStaleTempDirs(add);
  return checks;
}

type Add = (name: string, status: Status, detail: string) => void;

function checkConfig(add: Add, path: string | undefined): Config | null {
  try {
    const cfg = load(path);
    const names = [...cfg.remotes.keys()];
    add("config", "ok", names.length ? `valid — ${names.length} remote(s): ${names.join(", ")}` : "valid — no remotes configured yet");
    return cfg;
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    add("config", "fail", e.message);
    return null;
  }
}

function checkMappings(add: Add, cfg: Config, remote: Remote, localHome: string, suffix: string): void {
  const mappings = mergedMappings(cfg, remote.name);
  try {
    PathMapper.forPush(localHome, remote.home, mappings);
    add(`mappings${suffix}`, "ok", `${Object.keys(mappings).length} explicit mapping(s)`);
  } catch (e) {
    add(`mappings${suffix}`, "fail", (e as Error).message);
  }
}

function checkLocalSessions(add: Add, localHome: string): void {
  const projects = join(localHome, ".claude", "projects");
  if (!isDir(projects)) {
    add("local sessions", "warn", `${projects} does not exist — nothing to push yet`);
    return;
  }
  const dirs = projectDirs(projects);
  const sessions = dirs.reduce((n, d) => n + sessionFiles(join(projects, d)).length, 0);
  add("local sessions", "ok", `${dirs.length} project(s), ${sessions} session file(s)`);
}

function firstLine(cmd: string[]): string {
  const r = run(cmd, { timeoutMs: 10_000 });
  return r.stdout.trim().split("\n")[0] || "version unknown";
}

function checkLocalRsync(add: Add): void {
  if (!which("rsync")) add("rsync (local)", "fail", "not found — install it");
  else add("rsync (local)", "ok", firstLine(["rsync", "--version"]));
}

function checkRemote(add: Add, remote: Remote, suffix: string): void {
  const problem = remote.host ? remotePathProblem(remote.home) : null;
  if (problem) {
    add(`remote home${suffix}`, "fail", problem);
    return;
  }
  const t = new Transport(remote.host, remote.home);
  if (!remote.host) {
    add(`ssh${suffix}`, "ok", "local-path mode — no SSH involved");
  } else {
    const probe = probeSsh(remote.host, 10);
    if (probe.verdict !== PROBE_OK) {
      add(`ssh${suffix}`, "fail", probe.detail);
      return;
    }
    add(`ssh${suffix}`, "ok", probe.detail);
    const rv = t.runSsh("rsync --version 2>/dev/null | head -n1");
    if (rv.code !== 0 || !rv.stdout.trim()) add(`rsync (remote)${suffix}`, "fail", `not found on ${JSON.stringify(remote.host)} — install it`);
    else add(`rsync (remote)${suffix}`, "ok", rv.stdout.trim());
    if (t.runSsh(`test -d ${shellQuote(remote.home)}`).code !== 0) {
      add(`remote home${suffix}`, "fail", `${remote.home} does not exist on ${JSON.stringify(remote.host)}`);
      return;
    }
    add(`remote home${suffix}`, "ok", remote.home);
    checkClockSkew(add, t, suffix);
  }
  if (t.remoteProjectsExists()) add(`remote sessions${suffix}`, "ok", t.remoteProjects);
  else add(`remote sessions${suffix}`, "warn", `${t.remoteProjects} does not exist yet — created on first push`);
}

/** Newer-wins merging makes clocks load-bearing. */
function checkClockSkew(add: Add, t: Transport, suffix: string): void {
  const r = t.runSsh("date +%s", 10_000);
  const remote = Number.parseInt(r.stdout.trim(), 10);
  if (r.code !== 0 || !Number.isFinite(remote)) return;
  const skew = Math.abs(Math.floor(Date.now() / 1000) - remote);
  if (skew > MAX_SKEW_SECONDS) {
    add(`clock skew${suffix}`, "warn", `clock skew of ${skew}s with ${JSON.stringify(t.host)} — newer-wins merging may skip updates`);
  } else {
    add(`clock skew${suffix}`, "ok", `${skew}s`);
  }
}

function checkCache(add: Add, remote: Remote, localHome: string, suffix: string): void {
  const cache = pullCacheDir(remote, localHome);
  if (!isDir(join(cache, "raw"))) {
    add(`pull cache${suffix}`, "ok", `none yet — the first full pull fills ${cache}`);
    return;
  }
  add(`pull cache${suffix}`, "ok", `${formatBytes(duSize(cache))} at ${cache} — safe to delete`);
}

function duSize(path: string): number {
  let total = 0;
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // gone mid-walk: an estimate is fine
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          total += statSync(p).size;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(path);
  return total;
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

/** Projects outside the home that no mapping covers would be refused. */
function checkProjectCoverage(add: Add, cfg: Config, remote: Remote, localHome: string, suffix: string): void {
  let mapper: PathMapper;
  try {
    mapper = PathMapper.forPush(localHome, remote.home, mergedMappings(cfg, remote.name));
  } catch {
    return; // the mappings check already failed
  }
  const report = findOutsideHome(join(localHome, ".claude", "projects"), localHome, mapper, undefined, cfg.exclude);
  if (report.any) {
    const names = report.names;
    const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? "…" : "");
    add(`project coverage${suffix}`, "warn", `${names.length} project(s) outside home, not covered by any mapping: ${shown} — push/pull will refuse them`);
  } else {
    add(`project coverage${suffix}`, "ok", "home remap or mappings cover every project");
  }
}

function checkGitState(add: Add, localHome: string): void {
  const warnings = gitWarnings(join(localHome, ".claude", "projects"));
  if (!warnings.length) {
    add("git state", "ok", "no unpushed work detected in project repos");
    return;
  }
  const parts = warnings.slice(0, 4).map(([, s]) => {
    const flags = s.dirty ? ["dirty"] : [];
    if (s.ahead === null) flags.push("no upstream");
    else if (s.ahead) flags.push(`${s.ahead} unpushed`);
    return `${basename(s.path)} (${flags.join(", ")})`;
  });
  add(
    "git state",
    "warn",
    `${warnings.length} repo(s) with work that hasn't traveled via git: ${parts.join(", ")}${warnings.length > 4 ? "…" : ""} — sessions will arrive before the code does`,
  );
}

/** Other users' ~/.claude stores: claude-sync syncs only the current user's.
 * The classic trap is running as root on WSL. */
export function checkOtherStores(add: Add, localHome: string, roots = ["/home", "/root"], euid = process.geteuid?.() ?? -1): void {
  const found = otherStores(real(join(localHome, ".claude", "projects")), roots);
  if (!found.length) return;
  const names = found.join(", ");
  const plural = found.length > 1 ? "stores exist" : "store exists";
  if (euid === 0 && found.some((f) => !f.startsWith("/root"))) {
    add("session stores", "warn", `running as root: syncing /root/.claude, but another Claude Code session ${plural} at ${names} — claude-sync only syncs the store of the current user`);
  } else {
    add("session stores", "ok", `another Claude Code session ${plural} at ${names} — claude-sync only syncs the store of the current user`);
  }
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function homesUnder(root: string): string[] {
  if (root === "/root") return [root];
  try {
    return readdirSync(root).map((n) => join(root, n)).filter(isDir).toSorted();
  } catch {
    return [];
  }
}

/** ~/.claude dirs under ``roots`` that hold sessions, other than ``active``. */
function otherStores(active: string, roots: string[]): string[] {
  const found: string[] = [];
  for (const home of roots.flatMap(homesUnder)) {
    const store = join(home, ".claude", "projects");
    try {
      if (isDir(store) && real(store) !== active && projectDirs(store).length) found.push(join(home, ".claude"));
    } catch {
      // unreadable: skip silently
    }
  }
  return found;
}

function checkStaleTempDirs(add: Add): void {
  let stale: string[] = [];
  try {
    stale = readdirSync(tmpdir()).filter((n) => n.startsWith(TEMP_PREFIX)).toSorted().map((n) => join(tmpdir(), n));
  } catch {
    // no temp dir listing: nothing to report
  }
  if (stale.length) add("temp dirs", "warn", `${stale.length} stale staging dir(s) from interrupted runs, e.g. ${stale[0]} — safe to delete`);
  else add("temp dirs", "ok", "no stale staging dirs");
}
