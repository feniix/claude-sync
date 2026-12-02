/**
 * The command line. Logic lives in sync/transport/remap/config; this
 * module parses arguments, prompts, and renders output.
 *
 * Environment hooks (tests use them):
 *   CLAUDE_SYNC_CONFIG  config file path (same as --config)
 *   CLAUDE_SYNC_HOME    treat this directory as the local home
 */

import { existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as p from "@clack/prompts";
import { Command, Option } from "commander";
import pkg from "../package.json" with { type: "json" };
import { showBanner } from "./banner.ts";
import {
  claudeHopConfigPath,
  type Config,
  ConfigError,
  defaultConfigPath,
  emptyConfig,
  importClaudeHop,
  load,
  mergedMappings,
  NAME_RE,
  type Remote,
  resolveRemote,
  save,
  validateMerged,
} from "./config.ts";
import { runChecks } from "./doctor.ts";
import { run } from "./proc.ts";
import { clusterPrefixes, findOutsideHome, isExcluded, isOutsideHome, projectDirs, recoverPath, sessionFiles } from "./projects.ts";
import { PathMapper } from "./remap.ts";
import * as sync from "./sync.ts";
import { BATCH_SSH_OPTS, classifySshError, isDir, localRsyncAvailable, PROBE_NO_AUTH, PROBE_OK, probeSsh, TransportError } from "./transport.ts";
import { c, dim, err, fail, log, ok, out, table, warn } from "./ui.ts";
import { detectInstall, isNewer, latestVersion, MISE_TOOL } from "./upgrade.ts";

export const VERSION: string = pkg.version;

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

const KNOWN = [ConfigError, sync.SyncError, TransportError];

function isKnown(e: unknown): e is Error {
  // mapper validation throws plain Errors with a user-facing message
  return KNOWN.some((k) => e instanceof k) || (e instanceof Error && e.constructor === Error);
}

function failWith(msg: string): never {
  fail(msg);
  throw new Exit(1);
}

/** Run fn; a known error is printed as "✗ message" and exits 1. */
function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Exit || !isKnown(e)) throw e;
    return failWith(e.message);
  }
}

let configOverride: string | undefined;
const configPath = () => configOverride ?? process.env.CLAUDE_SYNC_CONFIG ?? defaultConfigPath();
const localHome = () => process.env.CLAUDE_SYNC_HOME || homedir();
const projectsOf = (home: string) => join(home, ".claude", "projects");

function loadConfig(): Config {
  return guard(() => load(configPath()));
}

async function ask<T>(v: Promise<T>): Promise<Exclude<T, symbol>> {
  const value = await v;
  if (p.isCancel(value)) {
    p.cancel("cancelled — nothing changed");
    throw new Exit(1);
  }
  return value as Exclude<T, symbol>;
}

const confirm = (message: string, initialValue = true) => ask(p.confirm({ message, initialValue }));
const text = (message: string, initialValue = "") => ask(p.text({ message, initialValue, defaultValue: initialValue })).then((s) => s.trim());

// ------------------------------------------------------------------ init

async function initCommand(): Promise<void> {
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

async function addRemoteTo(cfg: Config, name: string, path: string): Promise<void> {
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
    if (!(await confirm(`Map "${prefix}" onto the remote now?`))) continue;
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

// ---------------------------------------------------------------- import

function importCommand(opts: { from?: string; moveCache?: boolean }): void {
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

// ---------------------------------------------------------------- status

function statusCommand(remoteName: string | undefined): void {
  const cfg = loadConfig();
  const home = localHome();
  const projects = projectsOf(home);
  if (!isDir(projects)) failWith(`no local sessions at ${projects}`);
  const [target, mapper] = guard(() => {
    const t = resolveRemote(cfg, remoteName);
    return [t, PathMapper.forPush(home, t.home, mergedMappings(cfg, t.name))] as const;
  });
  const back = mapper.inverted();
  const seen = new Map<string, string>();
  let problems = 0;
  const rows: string[][] = [];
  let excluded = 0;
  for (const name of projectDirs(projects)) {
    if (isExcluded(name, cfg.exclude)) {
      excluded++;
      continue;
    }
    const mapped = mapper.remapDirname(name);
    const notes: string[] = [];
    if (mapped === name) {
      if (isOutsideHome(name, home, mapper)) {
        const [path, ambiguous] = recoverPath(join(projects, name));
        notes.push(
          c(
            "yellow",
            path !== null
              ? "⚠ outside home — needs a [mappings] prefix"
              : ambiguous
                ? "⚠ outside home — session cwd doesn't match the directory name (ambiguous)"
                : "⚠ outside home — path could not be determined",
          ),
        );
        problems++;
      } else {
        notes.push(dim("unchanged"));
      }
    }
    if (back.remapDirname(mapped) !== name) {
      notes.push(c("yellow", "⚠ ambiguous: won't round-trip"));
      problems++;
    }
    const other = seen.get(mapped);
    if (other !== undefined) {
      notes.push(c("red", `✗ collides with ${other}`));
      problems++;
    } else {
      seen.set(mapped, name);
    }
    rows.push([name, String(sessionFiles(join(projects, name)).length), mapped, notes.join(" ")]);
  }
  out(table(["Project", "Sessions", "On remote", "Notes"], rows, { title: `Local projects → ${target.name} (${target.host || target.home})`, align: ["left", "right", "left", "left"] }));
  if (excluded) out(dim(`${excluded} project(s) under [sync] exclude (${cfg.exclude.join(", ")}) are not synced`));
  if (problems) warn(c("yellow", `${problems} mapping problem(s) — fix them with a [mappings] entry in ${configPath()}`));
  else out(dim("Wrong mapping? Add the project under [mappings] in the config."));
}

// ------------------------------------------------------------ push / pull

function refuseIfRunning(force: boolean): void {
  if (!force && sync.hooks.claudeRunning()) failWith(sync.RUNNING_MSG);
}

function rejectUnknownOptions(args: string[]): void {
  const bad = args.find((a) => a.startsWith("--"));
  if (bad) failWith(`unknown option ${bad} — encoded project names start with a single "-"`);
}

/** The first operand is a remote iff it exactly names one; the rest are project selectors. */
function splitRemoteArgs(cfg: Config, args: string[]): [string | null, string[]] {
  rejectUnknownOptions(args);
  const [first, ...rest] = args;
  if (first === undefined) return [null, []];
  if (cfg.remotes.has(first)) {
    if (isDir(join(process.cwd(), first))) {
      err(dim(`note: ${JSON.stringify(first)} was treated as a remote name — use ./${first} to select the project of that name`));
    }
    return [first, rest];
  }
  guardRemoteTypos(cfg, args);
  return [null, args];
}

/** A bare word that names no directory and is close to a remote name is a typo. */
function guardRemoteTypos(cfg: Config, selectors: string[]): void {
  for (const sel of selectors) {
    if (sel.startsWith("-") || sel.includes("/") || sel === "." || sel === "..") continue;
    if (existsSync(join(process.cwd(), sel))) continue;
    const close = sync.closeMatch(sel, cfg.remotes.keys());
    if (close) failWith(`no project matching ${JSON.stringify(sel)} — did you mean remote ${JSON.stringify(close)}?`);
  }
}

function summaryBlock(report: sync.SyncReport): void {
  if (report.summary.size === 0) {
    ok("already in sync — nothing to transfer");
    return;
  }
  const rows = [...report.summary.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([proj, s]) => [proj, String(s.new), String(s.updated)]);
  out(table(["Project", "New", "Updated"], rows, { align: ["left", "right", "right"] }));
  ok(`${report.dryRun ? "would transfer" : "transferred"} ${report.totalFiles} file(s)`);
}

function renderReport(report: sync.SyncReport, done: string): void {
  if (report.dryRun) out(c("cyan", "dry run — nothing was written"));
  summaryBlock(report);
  if (report.skipped.length) {
    warn(c("yellow", `${report.skipped.length} file(s) skipped — destination copy is newer:`));
    for (const path of report.skipped) out(`  ${dim(path)}`);
  }
  if (report.conflicts.length) {
    warn(c("yellow", `${report.conflicts.length} path(s) left alone — a file on one side is a directory or symlink on the other:`));
    for (const path of report.conflicts) out(`  ${dim(path)}`);
  }
  if (report.summary.size && !report.dryRun) out(done);
  if (report.git.length) {
    err(c("yellow", "⚠ session context will arrive before the code does — remember to git push:", process.stderr));
    const rows = report.git.map(([, s]) => [s.path, s.dirty ? "yes" : "—", s.ahead === null ? "no upstream" : String(s.ahead)]);
    err(table(["Project", "Dirty", "Ahead"], rows));
  }
  if (report.backup) out(dim(`local sessions backed up to ${report.backup}`));
}

/** Every remote in turn; keep going when one fails, then summarize. */
function runAll(cfg: Config, verb: string, operation: (name: string) => sync.SyncReport): void {
  if (cfg.remotes.size === 0) failWith("no remotes configured — run: claude-sync init");
  let failures = 0;
  const rows: string[][] = [];
  for (const name of cfg.remotes.keys()) {
    out(c("bold", `— ${name}`));
    try {
      const report = operation(name);
      summaryBlock(report);
      if (report.conflicts.length) warn(c("yellow", `${report.conflicts.length} path(s) left alone (type differs locally): ${report.conflicts.join(", ")}`));
      rows.push([name, report.dryRun ? c("cyan", "dry run") : c("green", "✓ synced"), String(report.totalFiles)]);
    } catch (e) {
      if (!isKnown(e)) throw e;
      failures++;
      fail(e.message);
      rows.push([name, c("red", `✗ ${e.message}`), "—"]);
    }
  }
  out(table(["Remote", "Result", "Files"], rows, { title: `${verb} — all remotes`, align: ["left", "left", "right"] }));
  if (failures) failWith(c("red", `${failures} remote(s) failed`));
}

function bothRemoteAndAll(cfg: Config, args: string[]): void {
  if (args[0] && cfg.remotes.has(args[0])) failWith(`give a remote name (${JSON.stringify(args[0])}) or --all, not both`);
}

const prefixedLog = (name: string) => (msg: string) => out(`${dim(`• (${name})`)} ${msg}`);

type SyncFlags = { all?: boolean; dryRun?: boolean; yes?: boolean; force?: boolean; verbose?: boolean };

function pushCommand(args: string[], o: SyncFlags & { quietGit?: boolean }): void {
  const cfg = loadConfig();
  refuseIfRunning(Boolean(o.force));
  const home = localHome();
  const checkGit = !(o.quietGit || o.yes);
  const base = { localHome: home, dryRun: o.dryRun, force: o.force, verbose: o.verbose, checkGit };
  if (o.all) {
    bothRemoteAndAll(cfg, args);
    rejectUnknownOptions(args);
    guardRemoteTypos(cfg, args);
    runAll(cfg, "push", (name) => sync.push(cfg, { ...base, remote: name, projects: args, log: prefixedLog(name) }));
    return;
  }
  const [remote, selectors] = splitRemoteArgs(cfg, args);
  const report = guard(() => sync.push(cfg, { ...base, remote, projects: selectors, log }));
  renderReport(report, `run ${c("bold", "claude --resume")} on the other machine`);
}

async function pullCommand(args: string[], o: SyncFlags & { cache?: boolean }): Promise<void> {
  const cfg = loadConfig();
  refuseIfRunning(Boolean(o.force));
  const home = localHome();
  let backup = true;
  if (!o.dryRun && !o.yes && sync.offersBackup(home)) {
    backup = await confirm(`First pull into existing sessions at ${projectsOf(home)} — back them up first?`);
  }
  const base = { localHome: home, dryRun: o.dryRun, force: o.force, verbose: o.verbose, useCache: o.cache !== false, backup };
  if (o.all) {
    bothRemoteAndAll(cfg, args);
    rejectUnknownOptions(args);
    guardRemoteTypos(cfg, args);
    runAll(cfg, "pull", (name) => sync.pull(cfg, { ...base, remote: name, projects: args, log: prefixedLog(name) }));
    return;
  }
  const [remote, selectors] = splitRemoteArgs(cfg, args);
  const report = guard(() => sync.pull(cfg, { ...base, remote, projects: selectors, log }));
  renderReport(report, `run ${c("bold", "claude --resume")} to pick up where you left off`);
}

function diffCommand(args: string[]): void {
  const cfg = loadConfig();
  const home = localHome();
  const [remote, selectors] = splitRemoteArgs(cfg, args);
  const target = guard(() => resolveRemote(cfg, remote));
  const where = `${target.name} (${target.host || target.home})`;
  const attempt = (fn: () => sync.SyncReport) => {
    try {
      summaryBlock(fn());
    } catch (e) {
      if (!isKnown(e)) throw e;
      out(`${c("yellow", "~")} ${e.message}`);
    }
  };
  out(`${c("bold", "Outgoing")} (push → ${where})`);
  attempt(() => sync.push(cfg, { remote: target.name, localHome: home, projects: selectors, dryRun: true, force: true }));
  out(`\n${c("bold", "Incoming")} (pull ← ${where})`);
  attempt(() => sync.pull(cfg, { remote: target.name, localHome: home, projects: selectors, dryRun: true, force: true }));
}

// ------------------------------------------------------- doctor / upgrade

function doctorCommand(remote: string | undefined): void {
  const checks = guard(() => runChecks(configPath(), localHome(), remote));
  const icon = { ok: c("green", "✓"), warn: c("yellow", "⚠"), fail: c("red", "✗") };
  const width = Math.max(...checks.map((ch) => ch.name.length));
  for (const ch of checks) out(`${icon[ch.status]} ${c("bold", ch.name.padEnd(width))}  ${ch.detail}`);
  const failed = checks.filter((ch) => ch.status === "fail").length;
  if (failed) failWith(c("red", `${failed} check(s) failed`));
  out(c("green", "✓ ready to sync"));
}

async function upgradeCommand(): Promise<void> {
  out(dim("checking GitHub for the latest release…"));
  const latest = await latestVersion();
  if (latest === null) failWith("could not reach GitHub — try again later");
  if (!isNewer(latest, VERSION)) {
    ok(`already up to date (v${VERSION})`);
    return;
  }
  out(`v${latest} is available (this is v${VERSION})`);
  switch (detectInstall()) {
    case "mise":
      out(`update the pin in your mise config, or run: ${c("bold", `mise use -g ${MISE_TOOL}@${latest}`)}`);
      break;
    case "source":
      out("this is a source checkout — update it with git pull");
      break;
    default:
      out(`install it with: ${c("bold", `mise use -g ${MISE_TOOL}@${latest}`)}`);
  }
}

// --------------------------------------------------------------- remotes

function printRemotes(check: boolean): void {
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

async function removeRemote(name: string, yes: boolean): Promise<void> {
  const cfg = loadConfig();
  guard(() => resolveRemote(cfg, name));
  if (!yes && !(await confirm(`Remove remote ${JSON.stringify(name)}?`, false))) throw new Exit(1);
  cfg.remotes.delete(name);
  save(cfg, configPath());
  ok(`removed ${JSON.stringify(name)}`);
  if (!cfg.remotes.size) warn(c("yellow", "no remotes left — push/pull won't work until you add one"));
}

function renameRemote(old: string, name: string): void {
  const cfg = loadConfig();
  guard(() => resolveRemote(cfg, old));
  checkName(name);
  if (cfg.remotes.has(name)) failWith(`remote ${JSON.stringify(name)} already exists`);
  cfg.remotes = new Map([...cfg.remotes].map(([k, v]) => (k === old ? [name, { ...v, name }] : [k, v])));
  save(cfg, configPath());
  ok(`renamed ${JSON.stringify(old)} → ${JSON.stringify(name)}`);
}

// ------------------------------------------------------------------ main

const ARGS_HELP = "optional remote name (when several are configured), then project selectors — paths (e.g. '.') or encoded names from status; default: all projects";

export function buildProgram(): Command {
  const program = new Command("claude-sync")
    .description("Sync Claude Code sessions between machines over SSH — no cloud.")
    .version(VERSION, "--version", "print the version and exit")
    .option("-c, --config <path>", "config file (default: ~/.config/claude-sync/config.toml)")
    .hook("preAction", (cmd) => {
      configOverride = cmd.opts().config;
    })
    .showHelpAfterError();

  program.command("init").description("interactive setup: SSH host, connection test, remote-home detection").action(initCommand);

  program
    .command("import")
    .description("bring in claude-hop's remotes and mappings (nothing already here is overwritten)")
    .option("--from <path>", "claude-hop config (default: ~/.config/claude-hop/config.toml)")
    .option("--move-cache", "also move claude-hop's pull caches over, so the first pull needs no transfer")
    .action(importCommand);

  program.command("status").description("show local projects and the name each gets on the remote").argument("[remote]").action(statusCommand);

  const syncCommand = (name: string, description: string) =>
    program
      .command(name)
      .description(description)
      .argument("[args...]", ARGS_HELP)
      .option("--all", "sync every configured remote; keep going if one fails")
      .option("-n, --dry-run", "show what would sync")
      .option("-y, --yes", "answer yes to prompts")
      .option("--force", "sync even if Claude Code is running, and projects outside the home unchanged")
      .option("-v, --verbose", "list files skipped because the destination was newer")
      .allowUnknownOption();

  syncCommand("push", "send local sessions to a remote (merge, newer file wins)")
    .option("--quiet-git", "skip the unpushed-git-work advisory")
    .action(pushCommand);
  syncCommand("pull", "fetch a remote's sessions and merge them in (merge, newer file wins)")
    .addOption(new Option("--no-cache", "fetch everything again instead of using the pull cache"))
    .action(pullCommand);

  program
    .command("diff")
    .description("show what would sync in each direction, without writing anything")
    .argument("[args...]", ARGS_HELP)
    .allowUnknownOption()
    .action(diffCommand);

  program.command("doctor").description("check SSH, rsync, config, and local state").argument("[remote]", "check one remote (default: all)").action(doctorCommand);
  program.command("upgrade").description("check for a newer release").action(upgradeCommand);

  const remotes = program.command("remotes").description("see and manage the remotes this machine syncs with");
  remotes
    .command("list", { isDefault: true })
    .description("show configured remotes")
    .option("--check", "probe each remote over SSH")
    .action((o: { check?: boolean }) => printRemotes(Boolean(o.check)));
  remotes
    .command("add")
    .description("add a remote with the wizard")
    .argument("<name>")
    .action(async (name: string) => addRemoteTo(loadConfig(), name, configPath()));
  remotes
    .command("remove")
    .description("remove a remote from the config")
    .argument("<name>")
    .option("-y, --yes", "skip the confirmation")
    .action((name: string, o: { yes?: boolean }) => removeRemote(name, Boolean(o.yes)));
  remotes.command("rename").description("rename a remote").argument("<old>").argument("<new>").action(renameRemote);
  return program;
}

export async function main(argv = process.argv): Promise<number> {
  try {
    await buildProgram().exitOverride().parseAsync(argv);
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    const code = (e as { exitCode?: number; code?: string }).exitCode;
    if (typeof code === "number") return code; // commander: help, version, usage errors
    throw e;
  }
}
