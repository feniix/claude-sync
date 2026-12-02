/**
 * Thin command layer over rsync and ssh.
 *
 * host = "" selects local-path mode: the "remote" home is a directory on
 * this machine and rsync runs locally (tests use it; so can a mounted disk).
 *
 * Safety: rsync into a session directory always runs with -u (newer file
 * wins) and never with --delete: a sync only adds or updates. Only the
 * pull cache, claude-sync's own copy, is mirrored with --delete. -rlt
 * instead of -a: no devices or special files (a FIFO would hang the
 * remap), no permissions (a merge never changes an existing mode; new
 * files get the source mode minus the umask), symlinks kept as symlinks.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { run, which } from "./proc.ts";

export class TransportError extends Error {}

export const PROBE_OK = "reachable";
export const PROBE_NO_AUTH = "no-auth";
export const PROBE_TIMEOUT = "timeout";
export const PROBE_DNS = "dns";
export const PROBE_UNREACHABLE = "unreachable";

/** BatchMode: a probe never sits on an invisible password prompt;
 * accept-new: first contact reaches the auth layer. */
export const BATCH_SSH_OPTS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];

export type ProbeResult = { verdict: string; detail: string };

export function probeSsh(host: string, timeout = 8): ProbeResult {
  const r = run(["ssh", ...BATCH_SSH_OPTS, "-o", `ConnectTimeout=${timeout}`, host, "true"], {
    timeoutMs: (timeout + 15) * 1000,
  });
  if (r.missing) return { verdict: PROBE_UNREACHABLE, detail: "ssh not found on this machine" };
  if (r.timedOut) return { verdict: PROBE_TIMEOUT, detail: `connection to ${JSON.stringify(host)} timed out` };
  if (r.code === 0) return { verdict: PROBE_OK, detail: `${JSON.stringify(host)} reachable` };
  return classifySshError(host, r.stderr);
}

/** ssh's stderr as a verdict with the fix that actually applies. */
export function classifySshError(host: string, stderr: string): ProbeResult {
  const s = stderr.toLowerCase();
  if (s.includes("permission denied") || s.includes("too many authentication failures")) {
    return { verdict: PROBE_NO_AUTH, detail: `host reachable, but key-based auth isn't set up — run: ssh-copy-id ${host}` };
  }
  if (s.includes("timed out")) return { verdict: PROBE_TIMEOUT, detail: `connection to ${JSON.stringify(host)} timed out` };
  if (s.includes("could not resolve hostname") || s.includes("name or service not known")) {
    return { verdict: PROBE_DNS, detail: `could not resolve host ${JSON.stringify(host)}` };
  }
  const lines = stderr.trim().split("\n");
  return { verdict: PROBE_UNREACHABLE, detail: stderr.trim() ? lines[lines.length - 1]! : `cannot reach ${JSON.stringify(host)}` };
}

/** Characters a remote path may use: they need no quoting anywhere. */
const PLAIN_PATH = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Why ``path`` can't be used on an SSH remote, or null. rsync 3.2.4 and
 * later escape a remote path for the remote shell themselves, while older
 * versions and openrsync (macOS's /usr/bin/rsync) pass it as is, so no one
 * quoting works for both; a path that needs none behaves the same on all.
 */
export function remotePathProblem(path: string): string | null {
  if (PLAIN_PATH.test(path)) return null;
  const bad = [...path].find((ch) => !PLAIN_PATH.test(ch))!;
  return (
    `remote path ${JSON.stringify(path)} contains ${JSON.stringify(bad)} — rsync versions disagree on how to pass such paths to the ` +
    "remote shell, so claude-sync only uses remote paths made of letters, digits and @ % + = : , . / - _"
  );
}

/** POSIX shell quoting, like Python's shlex.quote. */
export function shellQuote(s: string): string {
  if (s === "") return "''";
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'"'"'`)}'`;
}

export type RsyncOptions = {
  dryRun?: boolean;
  newerWins?: boolean;
  mirror?: boolean;
  excludeFrom?: string | null;
  excludes?: readonly string[];
  checksum?: boolean;
};

export class Transport {
  constructor(
    readonly host: string, // "" = local-path mode
    readonly remoteHome: string,
  ) {}

  get remoteProjects(): string {
    return `${this.remoteHome}/.claude/projects`;
  }

  get remoteProjectsArg(): string {
    return this.remoteArg(this.remoteProjects);
  }

  /** A remote path as an rsync argument; refused unless it needs no quoting (see remotePathProblem). */
  remoteArg(path: string): string {
    if (!this.host) return path;
    const problem = remotePathProblem(path);
    if (problem) throw new TransportError(problem);
    return `${this.host}:${path}`;
  }

  remoteClaudePath(name: string): string {
    return `${this.remoteHome}/.claude/${name}`;
  }

  runSsh(command: string, timeoutMs = 30_000, input?: string) {
    if (!this.host) throw new TransportError("not an SSH remote (local-path mode)");
    const r = run(["ssh", this.host, command], { timeoutMs, input });
    if (r.missing) throw new TransportError("ssh not found on this machine");
    if (r.timedOut) throw new TransportError(`ssh to ${JSON.stringify(this.host)} timed out after ${timeoutMs / 1000}s`);
    return r;
  }

  /** Run a POSIX shell script on the remote (locally in local-path mode).
   * It goes to ``sh -s`` on stdin, so the login shell (fish, csh) never
   * parses it. */
  sh(script: string, timeoutMs = 30_000) {
    if (this.host) return this.runSsh("sh -s", timeoutMs, script);
    const r = run(["sh", "-s"], { timeoutMs, input: script });
    if (r.missing) throw new TransportError("sh not found on this machine");
    return r;
  }

  /** Every path under the remote projects dir, relative to it. */
  listProjects(): string[] {
    const root = this.remoteProjects;
    if (!this.host) {
      const out: string[] = [];
      const walk = (dir: string) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name);
          out.push(relative(root, p));
          if (e.isDirectory()) walk(p);
        }
      };
      if (existsSync(root)) walk(root);
      return out;
    }
    const r = this.runSsh(`cd ${shellQuote(root)} && find . -print0`, 120_000);
    if (r.code !== 0) throw new TransportError(`could not list ${root} on ${this.host}: ${r.stderr.trim()}`);
    return r.stdout.split("\0").filter((p) => p.startsWith("./")).map((p) => p.slice(2));
  }

  remoteExists(path: string): boolean {
    if (!this.host) return existsLstat(path);
    return this.runSsh(`test -e ${shellQuote(path)}`).code === 0;
  }

  remoteProjectsExists(): boolean {
    if (!this.host) return isDir(this.remoteProjects);
    return this.runSsh(`test -d ${shellQuote(this.remoteProjects)}`).code === 0;
  }

  ensureRemoteProjects(): void {
    if (!this.host) {
      try {
        mkdirSync(this.remoteProjects, { recursive: true });
      } catch (e) {
        throw new TransportError(`could not create ${this.remoteProjects}: ${(e as Error).message}`);
      }
      return;
    }
    const r = this.runSsh(`mkdir -p ${shellQuote(this.remoteProjects)}`);
    if (r.code !== 0) throw new TransportError(`could not create ${this.remoteProjects} on ${this.host}: ${r.stderr.trim()}`);
  }

  /**
   * Merge-copy src into dst; returns rsync's itemized change lines.
   * -u keeps whichever file is newer and nothing is deleted.
   * newerWins=false drops -u: only for the --verbose dry run that lists
   * what a real merge skipped. mirror makes dst an exact copy (--delete,
   * no -u, dirs kept writable): only for the pull cache, never a session
   * dir (excluded paths are dropped from it too). excludeFrom names a
   * file of extra exclude patterns, excludes lists more; checksum
   * compares contents instead of size and mtime (-u still keeps a newer
   * destination file).
   */
  rsync(src: string, dst: string, o: RsyncOptions = {}): string[] {
    const cmd = ["rsync", "-rlt", "--itemize-changes", "--exclude", "*.tmp"];
    if (o.mirror) cmd.push("--delete", "--delete-excluded", "--chmod=Du+rwx");
    else if (o.newerWins ?? true) cmd.push("-u");
    if (o.excludeFrom) cmd.push(`--exclude-from=${o.excludeFrom}`);
    for (const pattern of o.excludes ?? []) cmd.push(`--exclude=${pattern}`);
    if (o.checksum) cmd.push("-c");
    if (o.dryRun) cmd.push("--dry-run");
    cmd.push(src, dst);
    const r = run(cmd);
    if (r.missing) throw new TransportError("rsync not found on this machine — install it first");
    if (r.code !== 0) {
      throw new TransportError(`rsync failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
    }
    return r.stdout.split("\n").filter((l) => l.trim());
  }
}

export function localRsyncAvailable(): boolean {
  return which("rsync") !== null;
}

function existsLstat(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
