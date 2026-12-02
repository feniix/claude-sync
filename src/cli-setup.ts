/** Setup commands: init, import and remotes. */

import { existsSync, mkdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { showBanner } from "./banner.ts";
import { confirm, configPath, Exit, failWith, guard, loadConfig, localHome, projectsOf, text, VERSION } from "./cli-common.ts";
import { claudeHopConfigPath, type Config, ConfigError, emptyConfig, importClaudeHop, load, mergedMappings, NAME_RE, type Remote, resolveRemote, save, validateMerged } from "./config.ts";
import { run } from "./proc.ts";
import { clusterPrefixes, findOutsideHome } from "./projects.ts";
import { PathMapper } from "./remap.ts";
import * as sync from "./sync.ts";
import { BATCH_SSH_OPTS, classifySshError, isDir, localRsyncAvailable, PROBE_NO_AUTH, PROBE_OK, probeSsh, remotePathProblem } from "./transport.ts";
import { c, dim, fail, ok, out, table, warn } from "./ui.ts";

export async function initCommand(): Promise<void> {
  showBanner(VERSION);
  const path = configPath();
  if (existsSync(path)) {
    await initExisting(path);
    return;
  }
  if (existsSync(claudeHopConfigPath()) && (await confirm(`Found a claude-hop config at ${claudeHopConfigPath()} — import its remotes and mappings?`))) {
    importCommand({});
    return;
  }
  const remote = await wizardRemote(null);
  const cfg = emptyConfig();
  cfg.remotes.set(remote.name, remote);
  save(cfg, path);
  ok(`wrote ${path}`);
  out(`Run ${c("bold", "claude-sync status")} to check how your projects will map.`);
}

async function initExisting(path: string): Promise<void> {
  let cfg: Config;
  try {
    cfg = load(path);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    if (!(await confirm(`${path} exists but can't be parsed — overwrite it?`, false))) throw new Exit(1);
    const remote = await wizardRemote(null);
    const fresh = emptyConfig();
    fresh.remotes.set(remote.name, remote);
    save(fresh, path);
    ok(`wrote ${path}`);
    return;
  }
  out(`Config already exists (remotes: ${[...cfg.remotes.keys()].join(", ") || "none"}).`);
  if (!(await confirm("Add a new remote to it?"))) {
    out("nothing changed");
    return;
  }
  await addRemoteTo(cfg, await text("Name for the new remote"), path);
}

function checkName(name: string): void {
  if (!NAME_RE.test(name)) failWith(`invalid remote name ${JSON.stringify(name)} — letters, digits, - and _ only`);
}

export async function addRemoteTo(cfg: Config, name: string, path: string): Promise<void> {
  checkName(name);
  if (cfg.remotes.has(name)) failWith(`remote ${JSON.stringify(name)} already exists`);
  cfg.remotes.set(name, await wizardRemote(name));
  guard(() => validateMerged(cfg, name));
  save(cfg, path);
  ok(`added remote ${JSON.stringify(name)} (${cfg.remotes.size} configured)`);
}

/** The host/home wizard; prompts for a name when not given. */
async function wizardRemote(name: string | null): Promise<Remote> {
  const host = await text("SSH host of the other machine (alias or hostname; leave empty for a local directory)");
  let home: string;
  if (host) {
    out(dim(`connecting to ${host}…`));
    const probe = probeRemote(host);
    let detected = "";
    if (probe.error) {
      fail(`could not reach ${host}: ${probe.error}`);
      if (!(await confirm("Continue anyway and enter the remote home manually?", false))) throw new Exit(1);
    } else {
      ok(`SSH connection to ${host} works`);
      if (probe.rsync) ok("rsync found on the remote");
      else warn("rsync not found on the remote — install it");
      if (probe.home) ok(`detected remote home: ${probe.home}`);
      detected = probe.home;
    }
    home = detected || (await text("Remote home directory (e.g. /Users/alice)"));
  } else {
    home = await text("Local directory that plays the remote home (absolute path)");
  }
  if (!home.startsWith("/")) failWith(`home must be an absolute path, got ${JSON.stringify(home)}`);
  const problem = host ? remotePathProblem(home.replace(/\/+$/, "")) : null;
  if (problem) failWith(problem);
  const remoteName = name ?? (await text("Name for this remote", suggestName(host)));
  checkName(remoteName);
  if (localRsyncAvailable()) ok("rsync found locally");
  else warn("rsync not found locally — install it before syncing");
  const remote: Remote = { name: remoteName, host, home: home.replace(/\/+$/, ""), mappings: {} };
  await offerOutsideHomeMappings(remote);
  return remote;
}

/** Projects outside the local home need a mapping prefix, or push/pull will
 * refuse them: offer to add one now. */
async function offerOutsideHomeMappings(remote: Remote): Promise<void> {
  const home = localHome();
  let mapper: PathMapper;
  try {
    mapper = PathMapper.forPush(home, remote.home, {});
  } catch {
    return;
  }
  const report = findOutsideHome(projectsOf(home), home, mapper);
  if (!report.any) return;
  warn(`${report.names.length} local project(s) live outside your home — the home remap can't place them on this remote.`);
  for (const prefix of clusterPrefixes(report.validated.values())) {
    // oxlint-disable-next-line no-await-in-loop -- one question at a time
    if (!(await confirm(`Map "${prefix}" onto the remote now?`))) continue;
    // oxlint-disable-next-line no-await-in-loop -- one question at a time
    const target = (await text("  remote path for this prefix", `${remote.home}/${basename(prefix)}`)).replace(/\/+$/, "");
    if (target.startsWith("/") && target !== remote.home) {
      remote.mappings[prefix] = target;
      ok(`mapping added: "${prefix}" = "${target}"`);
    } else {
      warn("skipped — target must be absolute and not the remote home");
    }
  }
  for (const n of report.undetermined) out(dim(`${n}: path could not be determined — map it manually if needed`));
  for (const n of report.ambiguous) out(dim(`${n}: session cwd doesn't match the directory name — map it manually`));
}

export function suggestName(host: string): string {
  if (!host) return "local";
  const label = (host.split("@").pop() ?? "").split(".")[0]!.replace(/[^A-Za-z0-9_-]/g, "");
  return label && /^[A-Za-z0-9]/.test(label) ? label.toLowerCase() : "remote";
}

/** BatchMode: never hang on an invisible password prompt. */
function probeRemote(host: string): { home: string; rsync: boolean; error: string } {
  const r = run(["ssh", ...BATCH_SSH_OPTS, "-o", "ConnectTimeout=10", host, 'echo "$HOME"; command -v rsync || echo __NO_RSYNC__'], { timeoutMs: 30_000 });
  if (r.missing) return { home: "", rsync: false, error: "ssh not found on this machine" };
  if (r.timedOut) return { home: "", rsync: false, error: "connection timed out" };
  if (r.code !== 0) return { home: "", rsync: false, error: classifySshError(host, r.stderr).detail };
  const lines = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return { home: lines[0] ?? "", rsync: lines.length > 1 && lines[1] !== "__NO_RSYNC__", error: "" };
}

export function importCommand(opts: { from?: string; moveCache?: boolean }): void {
  const from = opts.from ?? claudeHopConfigPath();
  const path = configPath();
  const fresh = !existsSync(path);
  const cfg = fresh ? emptyConfig() : loadConfig();
  const added = guard(() => importClaudeHop(cfg, from, fresh));
  save(cfg, path);
  if (added.length) ok(`imported ${added.length} remote(s) from ${from}: ${added.join(", ")}`);
  else ok(`nothing new in ${from} — ${path} already has its remotes`);
  if (!opts.moveCache) return;
  for (const remote of cfg.remotes.values()) {
    const theirs = sync.pullCacheDir(remote, localHome(), "claude-hop");
    const ours = sync.pullCacheDir(remote, localHome());
    if (!isDir(join(theirs, "raw")) || existsSync(ours)) continue;
    guard(() => {
      mkdirSync(dirname(ours), { recursive: true, mode: 0o700 });
      renameSync(theirs, ours);
    });
    ok(`moved claude-hop's pull cache for ${remote.name} to ${ours} — the next pull remaps it once, without a transfer`);
  }
}

export function printRemotes(check: boolean): void {
  const cfg = loadConfig();
  const status = (r: Remote): string => {
    if (!check) return dim("—");
    if (!r.host) return "local";
    const probe = probeSsh(r.host);
    if (probe.verdict === PROBE_OK) return c("green", "✓ reachable");
    if (probe.verdict === PROBE_NO_AUTH) return c("yellow", "✗ no auth");
    return c("red", "✗ unreachable");
  };
  const rows = [...cfg.remotes.values()].map((r) => [r.name, r.host || dim("(local path)"), r.home, String(Object.keys(mergedMappings(cfg, r.name)).length), status(r)]);
  out(table(["Name", "Host", "Home", "Mappings", "Status"], rows, { title: "Remotes", align: ["left", "left", "left", "right", "left"] }));
  if (!cfg.remotes.size) out(c("yellow", "no remotes configured — run claude-sync init"));
}

export async function removeRemote(name: string, yes: boolean): Promise<void> {
  const cfg = loadConfig();
  guard(() => resolveRemote(cfg, name));
  if (!yes && !(await confirm(`Remove remote ${JSON.stringify(name)}?`, false))) throw new Exit(1);
  cfg.remotes.delete(name);
  save(cfg, configPath());
  ok(`removed ${JSON.stringify(name)}`);
  if (!cfg.remotes.size) warn(c("yellow", "no remotes left — push/pull won't work until you add one"));
}

export function renameRemote(old: string, name: string): void {
  const cfg = loadConfig();
  guard(() => resolveRemote(cfg, old));
  checkName(name);
  if (cfg.remotes.has(name)) failWith(`remote ${JSON.stringify(name)} already exists`);
  cfg.remotes = new Map([...cfg.remotes].map(([k, v]) => (k === old ? [name, { ...v, name }] : [k, v])));
  save(cfg, configPath());
  ok(`renamed ${JSON.stringify(old)} → ${JSON.stringify(name)}`);
}
