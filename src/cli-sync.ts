/** status, push, pull and diff: argument handling and report rendering. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { confirm, configPath, Exit, failWith, guard, isKnown, loadConfig, localHome, projectsOf } from "./cli-common.ts";
import { type Config, mergedMappings, resolveRemote } from "./config.ts";
import { isExcluded, isOutsideHome, projectDirs, recoverPath, sessionFiles } from "./projects.ts";
import { PathMapper } from "./remap.ts";
import * as sync from "./sync.ts";
import { isDir } from "./transport.ts";
import { c, dim, err, fail, log, ok, out, table, warn } from "./ui.ts";

export function statusCommand(remoteName: string | undefined): void {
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
        notes.push(c("yellow", outsideHomeNote(path, ambiguous)));
        problems++;
      } else {
        notes.push(dim("unchanged"));
      }
    }
    if (back.remapDirname(mapped) !== name) {
      notes.push(c("yellow", "⚠ comes back as another path — push/pull stop; fix [mappings]"));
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
    ok("sessions already in sync — nothing to transfer");
  } else {
    const rows = [...report.summary.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([proj, s]) => [proj, String(s.new), String(s.updated)]);
    out(table(["Project", "New", "Updated"], rows, { align: ["left", "right", "right"] }));
    ok(`${report.dryRun ? "would transfer" : "transferred"} ${report.totalFiles} file(s)`);
  }
  promptHistoryLine(report);
}

function promptHistoryLine(report: sync.SyncReport): void {
  if (report.promptHistoryError) fail(`prompt history not merged: ${report.promptHistoryError}`);
  const result = report.promptHistory;
  if (result === null) return;
  const n = result.gained;
  if (n === 0) out(dim("prompt history: nothing new to add"));
  else ok(`prompt history: ${report.dryRun ? "would add" : "added"} ${n} ${n === 1 ? "entry" : "entries"}`);
  if (result.unreadable) out(dim(`prompt history: ${result.unreadable} line(s) that aren't JSON left where they are`));
}

function renderReport(report: sync.SyncReport, done: string): void {
  if (report.dryRun) out(c("cyan", "dry run — sessions and prompt history left unchanged"));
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
      if (report.promptHistoryError) {
        failures++;
        const sessions = report.dryRun ? "dry run" : "sessions synced";
        rows.push([name, c("yellow", `⚠ ${sessions}; prompt history not merged`), String(report.totalFiles)]);
      } else {
        rows.push([name, report.dryRun ? c("cyan", "dry run") : c("green", "✓ synced"), String(report.totalFiles)]);
      }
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

export function pushCommand(args: string[], o: SyncFlags & { quietGit?: boolean }): void {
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
  if (report.promptHistoryError) throw new Exit(1);
}

export async function pullCommand(args: string[], o: SyncFlags & { cache?: boolean }): Promise<void> {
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
  if (report.promptHistoryError) throw new Exit(1);
}

export function diffCommand(args: string[]): void {
  const cfg = loadConfig();
  const home = localHome();
  const [remote, selectors] = splitRemoteArgs(cfg, args);
  const target = guard(() => resolveRemote(cfg, remote));
  const where = `${target.name} (${target.host || target.home})`;
  let historyFailed = false;
  const attempt = (fn: () => sync.SyncReport) => {
    try {
      const report = fn();
      summaryBlock(report);
      historyFailed ||= report.promptHistoryError !== null;
    } catch (e) {
      if (!isKnown(e)) throw e;
      out(`${c("yellow", "~")} ${e.message}`);
    }
  };
  out(`${c("bold", "Outgoing")} (push → ${where})`);
  attempt(() => sync.push(cfg, { remote: target.name, localHome: home, projects: selectors, dryRun: true, force: true }));
  out(`\n${c("bold", "Incoming")} (pull ← ${where})`);
  attempt(() => sync.pull(cfg, { remote: target.name, localHome: home, projects: selectors, dryRun: true, force: true }));
  if (historyFailed) throw new Exit(1);
}

function outsideHomeNote(path: string | null, ambiguous: boolean): string {
  if (path !== null) return "⚠ outside home — needs a [mappings] prefix";
  if (ambiguous) return "⚠ outside home — session cwd doesn't match the directory name (ambiguous)";
  return "⚠ outside home — path could not be determined";
}
