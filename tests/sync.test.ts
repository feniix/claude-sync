import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tryLock } from "../src/libc.ts";
import { run } from "../src/proc.ts";
import { encodePath } from "../src/remap.ts";
import * as sync from "../src/sync.ts";
import { Transport } from "../src/transport.ts";
import { localCfg, makeSession, NEW, OLD, outsideProject, projectDir, sessionCwd, useHomes } from "./helpers.ts";

const h = useHomes();
const read = (p: string) => readFileSync(p, "utf8");
const setMtime = (p: string, seconds: number) => utimesSync(p, seconds, seconds);
const remoteProject = (rel: string) => projectDir(h.remote, rel);
const localOut = (rel: string, name = "s1.jsonl") => join(projectDir(h.local, rel), name);
const pull = (o: sync.PullOptions = {}, cfg = localCfg(h.remote)) => sync.pull(cfg, { localHome: h.local, ...o });
const push = (o: sync.PushOptions = {}, cfg = localCfg(h.remote)) => sync.push(cfg, { localHome: h.local, ...o });

describe("push", () => {
  test("creates remapped sessions on the remote", () => {
    makeSession(h.local, "work/webshop");
    const report = push();
    expect(sessionCwd(join(remoteProject("work/webshop"), "s1.jsonl"))).toBe(`${h.remote}/work/webshop`);
    expect(report.totalFiles).toBe(1);
  });

  test("dry run writes nothing", () => {
    makeSession(h.local, "work/webshop");
    const report = push({ dryRun: true });
    expect(report.totalFiles).toBe(1);
    expect(existsSync(join(h.remote, ".claude"))).toBe(false);
  });

  test("newer remote file wins; older is updated; nothing is deleted", () => {
    const f = makeSession(h.local, "work/webshop");
    makeSession(h.local, "work/webshop", "s2.jsonl");
    setMtime(f, OLD);
    const target = remoteProject("work/webshop");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "s1.jsonl"), "remote version — newer\n");
    setMtime(join(target, "s1.jsonl"), NEW);
    writeFileSync(join(target, "s2.jsonl"), "remote version — older\n");
    setMtime(join(target, "s2.jsonl"), OLD - 1000);
    writeFileSync(join(target, "remote-only.jsonl"), "x\n");
    const report = push({ verbose: true });
    expect(read(join(target, "s1.jsonl"))).toBe("remote version — newer\n");
    expect(sessionCwd(join(target, "s2.jsonl"))).toBe(`${h.remote}/work/webshop`);
    expect(existsSync(join(target, "remote-only.jsonl"))).toBe(true);
    expect(report.skipped).toEqual([`${encodePath(`${h.remote}/work/webshop`)}/s1.jsonl`]);
  });

  test("refuses while Claude Code runs, or without sessions", () => {
    makeSession(h.local, "work/webshop");
    sync.hooks.claudeRunning = () => true;
    expect(() => push()).toThrow(/appears to be running/);
    sync.hooks.claudeRunning = () => false;
    const empty = useless();
    expect(() => sync.push(localCfg(h.remote), { localHome: empty })).toThrow(/no local sessions/);
  });

  test("refuses outside-home projects with a snippet; --force or a mapping lets them through", () => {
    makeSession(h.local, "work/webshop");
    outsideProject(h.local, "/mnt/c/Users/tasos/proj-a");
    outsideProject(h.local, "/mnt/c/Users/tasos/proj-b");
    let message = "";
    try {
      push();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("outside the home directory");
    expect(message).toContain("[remotes.default.mappings]");
    expect(message).toContain(`"/mnt/c/Users/tasos" = "${h.remote}/tasos"`);
    expect(message).toContain("re-run with --force to push them unchanged");
    expect(existsSync(join(h.remote, ".claude"))).toBe(false);
    push({ force: true });
    expect(existsSync(join(h.remote, ".claude", "projects", "-mnt-c-Users-tasos-proj-a"))).toBe(true);
    push({}, localCfg(h.remote, { "/mnt/c/Users/tasos": `${h.remote}/tasos` }));
    expect(sessionCwd(join(remoteProject("tasos/proj-a"), "s1.jsonl"))).toBe(`${h.remote}/tasos/proj-a`);
  });

  test("selected projects only; unknown ones are named", () => {
    makeSession(h.local, "work/webshop");
    makeSession(h.local, "work/beta");
    push({ projects: [`${h.local}/work/beta`] });
    expect(readdirSync(join(h.remote, ".claude", "projects"))).toEqual([encodePath(`${h.remote}/work/beta`)]);
    expect(() => push({ projects: [`${h.local}/work/betaa`] })).toThrow(/did you mean/);
  });

  test("prompt history and agents only when enabled; agents go verbatim", () => {
    makeSession(h.local, "work/webshop");
    writeFileSync(join(h.local, ".claude", "history.jsonl"), `${JSON.stringify({ project: `${h.local}/work/webshop` })}\n`);
    mkdirSync(join(h.local, ".claude", "agents"));
    writeFileSync(join(h.local, ".claude", "agents", "helper.md"), `works on ${h.local}/work/webshop\n`);
    const off = localCfg(h.remote);
    off.include_history = false;
    expect(push({}, off).promptHistory).toBeNull();
    expect(existsSync(join(h.remote, ".claude", "history.jsonl"))).toBe(false);
    const cfg = localCfg(h.remote);
    cfg.include_agents = true;
    const report = push({}, cfg);
    expect(report.promptHistory?.gained).toBe(1);
    expect(read(join(h.remote, ".claude", "history.jsonl"))).toContain(`${h.remote}/work/webshop`);
    expect(read(join(h.remote, ".claude", "agents", "helper.md"))).toBe(`works on ${h.local}/work/webshop\n`);
    expect(report.summary.has("agents")).toBe(true);
    writeFileSync(join(h.remote, ".claude", "agents", "reviewer.md"), "review\n");
    pull({}, cfg);
    expect(read(join(h.local, ".claude", "agents", "reviewer.md"))).toBe("review\n");
  });

  test("git advisory reports a dirty repo", () => {
    const repo = join(h.local, "work", "webshop");
    mkdirSync(repo, { recursive: true });
    run(["git", "-C", repo, "init", "-q"]);
    writeFileSync(join(repo, "f.txt"), "uncommitted\n");
    makeSession(h.local, "work/webshop");
    const report = push({ checkGit: true });
    expect(report.git.length).toBe(1);
    expect(report.git[0]![1].dirty).toBe(true);
    expect(push().git).toEqual([]);
  });
});

function useless(): string {
  const d = join(h.root, "empty-home");
  mkdirSync(join(d, ".claude", "projects"), { recursive: true });
  return d;
}

describe("pull", () => {
  test("remaps remote sessions", () => {
    makeSession(h.remote, "work/webshop");
    expect(pull().totalFiles).toBe(1);
    expect(sessionCwd(localOut("work/webshop"))).toBe(`${h.local}/work/webshop`);
  });

  test("without remote sessions", () => {
    expect(() => pull()).toThrow(/no sessions on the remote/);
  });

  test("first pull backs up existing sessions once, when asked", () => {
    makeSession(h.local, "work/mine");
    makeSession(h.remote, "work/beta");
    expect(sync.offersBackup(h.local)).toBe(true);
    const report = pull({ backup: true });
    expect(report.backup).not.toBeNull();
    expect(run(["tar", "-tzf", report.backup!]).stdout).toContain("s1.jsonl");
    expect(sync.offersBackup(h.local)).toBe(false);
    expect(pull({ backup: true }).backup).toBeNull();
  });

  test("a claude-hop first pull counts as the first pull", () => {
    makeSession(h.local, "work/mine");
    writeFileSync(join(h.local, ".claude", ".claude-hop-pulled"), "");
    expect(sync.offersBackup(h.local)).toBe(false);
  });

  test("dry run writes nothing to the store", () => {
    makeSession(h.remote, "work/beta");
    const report = pull({ dryRun: true });
    expect(report.totalFiles).toBe(1);
    expect(readdirSync(join(h.local, ".claude", "projects"))).toEqual([]);
  });

  test("a resumed session's update lands on the second pull with its mtime", () => {
    const f = makeSession(h.remote, "work/webshop");
    setMtime(f, OLD);
    pull();
    expect(Math.abs(statSync(localOut("work/webshop")).mtimeMs / 1000 - OLD)).toBeLessThan(1);
    writeFileSync(f, `${JSON.stringify({ cwd: `${h.remote}/work/webshop`, msg: "resumed over there" })}\n`);
    setMtime(f, NEW);
    pull();
    const text = read(localOut("work/webshop"));
    expect(text).toContain("resumed over there");
    expect(text).toContain(`${h.local}/work/webshop`);
  });

  test("refuses outside-home projects on the remote with a local-side snippet", () => {
    outsideProject(h.remote, "/mnt/c/Users/tasos/proj");
    expect(() => pull()).toThrow(`"${h.local}/proj" = "/mnt/c/Users/tasos/proj"`);
    expect(() => pull()).toThrow("re-run with --force to pull them unchanged");
  });

  test("a selected pull names the remote in its outside-home snippet", () => {
    outsideProject(h.remote, "/mnt/c/Users/tasos/proj");
    expect(() => pull({ projects: ["-mnt-c-Users-tasos-proj"] })).toThrow("[remotes.default.mappings]");
  });

  test("full round trip converges", () => {
    makeSession(h.local, "work/webshop");
    push();
    makeSession(h.remote, "work/webshop", "s2.jsonl");
    makeSession(h.remote, "other/beta");
    pull();
    expect(existsSync(localOut("work/webshop"))).toBe(true);
    expect(sessionCwd(localOut("work/webshop", "s2.jsonl"))).toBe(`${h.local}/work/webshop`);
    expect(sessionCwd(localOut("other/beta"))).toBe(`${h.local}/other/beta`);
  });
});

describe("merge safety", () => {
  test("a remote FIFO is skipped, not hung on", () => {
    const f = makeSession(h.remote, "work/webshop");
    run(["mkfifo", join(f, "..", "pipe.jsonl")]);
    expect(pull().totalFiles).toBe(1);
    expect(() => lstatSync(localOut("work/webshop", "pipe.jsonl"))).toThrow();
  });

  test("the merge keeps local directory modes", () => {
    makeSession(h.remote, "work/webshop");
    chmodSync(remoteProject("work/webshop"), 0o755);
    const mine = projectDir(h.local, "work/webshop");
    mkdirSync(mine, { recursive: true });
    chmodSync(mine, 0o700);
    pull();
    expect(statSync(mine).mode & 0o777).toBe(0o700);
    expect(existsSync(join(mine, "s1.jsonl"))).toBe(true);
  });

  test("Claude Code started during the pull stops the merge", () => {
    makeSession(h.remote, "work/webshop");
    const real = Transport.prototype.rsync;
    let calls = 0;
    Transport.prototype.rsync = function (...args) {
      if (++calls === 1) sync.hooks.claudeRunning = () => true; // started during the fetch
      return real.apply(this, args);
    };
    try {
      expect(() => pull()).toThrow(/appears to be running/);
    } finally {
      Transport.prototype.rsync = real;
    }
    expect(existsSync(projectDir(h.local, "work/webshop"))).toBe(false);
  });

  test("one pull at a time; a dry run needs no lock", () => {
    makeSession(h.remote, "work/webshop");
    const release = tryLock(join(h.local, ".claude", ".claude-sync-pull.lock"))!;
    try {
      expect(() => pull({ useCache: false })).toThrow(/another claude-sync pull/);
      pull({ dryRun: true, useCache: false });
    } finally {
      release();
    }
    pull();
    expect(existsSync(localOut("work/webshop"))).toBe(true);
  });

  test("backups in the same second do not overwrite each other", () => {
    makeSession(h.local, "work/mine");
    sync.hooks.now = () => new Date(2026, 0, 2, 3, 4, 5);
    const projects = join(h.local, ".claude", "projects");
    const first = sync.makeBackup(projects, h.local);
    const second = sync.makeBackup(projects, h.local);
    expect(first.endsWith("claude-sync-projects-20260102-030405.tar.gz")).toBe(true);
    expect(second.endsWith("claude-sync-projects-20260102-030405-2.tar.gz")).toBe(true);
    for (const b of [first, second]) expect(run(["tar", "-tzf", b]).stdout).toContain("s1.jsonl");
  });

  test("type conflicts are left alone and reported", () => {
    const theirs = projectDir(h.remote, "work/webshop");
    makeSession(h.remote, "work/webshop");
    mkdirSync(join(theirs, "node"));
    writeFileSync(join(theirs, "node", "inner.txt"), "remote dir\n");
    writeFileSync(join(theirs, "a[1]*"), "remote file\n");
    writeFileSync(join(theirs, "plain.txt"), "remote\n");
    makeSession(h.remote, "work/linked");
    const elsewhere = join(h.root, "elsewhere");
    mkdirSync(elsewhere);
    const mine = projectDir(h.local, "work/webshop");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "node"), "local file, newer\n");
    mkdirSync(join(mine, "a[1]*"));
    symlinkSync(elsewhere, projectDir(h.local, "work/linked"));

    const report = pull({ verbose: true });
    const web = encodePath(`${h.local}/work/webshop`);
    expect(report.conflicts.toSorted()).toEqual([`${web}/a[1]*`, `${web}/node`, encodePath(`${h.local}/work/linked`)].toSorted());
    expect(read(join(mine, "node"))).toBe("local file, newer\n");
    expect(statSync(join(mine, "a[1]*")).isDirectory()).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(join(mine, "plain.txt"))).toBe(true);
    expect(report.skipped).toEqual([]);
  });

  test("a same-length mapping change rewrites old paths once", () => {
    const f = makeSession(h.remote, "src/app");
    const cfgA = localCfg(h.remote, { [`${h.local}/oldxx`]: `${h.remote}/src/app` });
    const cfgB = localCfg(h.remote, { [`${h.local}/newxx`]: `${h.remote}/src/app` });
    pull({ useCache: false }, cfgA);
    const oldFile = join(h.local, ".claude", "projects", encodePath(`${h.local}/oldxx`), "s1.jsonl");
    const newFile = join(h.local, ".claude", "projects", encodePath(`${h.local}/newxx`), "s1.jsonl");
    mkdirSync(join(newFile, ".."), { recursive: true });
    writeFileSync(newFile, readFileSync(oldFile));
    const st = statSync(f);
    utimesSync(newFile, st.atime, st.mtime);
    expect(pull({ useCache: false }, cfgB).totalFiles).toBe(1);
    expect(read(newFile)).toContain(`"${h.local}/newxx"`);
    expect(pull({ useCache: false }, cfgB).totalFiles).toBe(0);
  });

  test("a selected pull does not settle a mapping change", () => {
    makeSession(h.remote, "work/webshop");
    pull();
    const record = join(h.local, ".claude", ".claude-sync-mappings.json");
    const before = read(record);
    expect(before).toContain(`:${h.remote}`);
    pull({ projects: [`${h.local}/work/webshop`] }, localCfg(h.remote, { [`${h.local}/elsewhere`]: `${h.remote}/nowhere` }));
    expect(read(record)).toBe(before);
  });
});

/** Collects the base names of files a cached pull stages. */
const spyStaged = () => {
  const calls: string[] = [];
  sync.hooks.staged = (rel) => calls.push(rel.split("/").pop()!);
  return calls;
};

describe("pull cache", () => {
  const cacheOf = () => sync.pullCacheDir(localCfg(h.remote).remotes.get("default")!, h.local);

  test("location and key", () => {
    const r = localCfg(join(h.root, "r")).remotes.get("default")!;
    expect(sync.pullCacheDir(r, h.root).startsWith(join(h.root, ".cache", "claude-sync"))).toBe(true);
    process.env.XDG_CACHE_HOME = join(h.root, "xdg");
    expect(sync.pullCacheDir(r, h.root).startsWith(join(h.root, "xdg", "claude-sync"))).toBe(true);
    expect(sync.pullCacheDir({ ...r, name: "other" }, h.root)).toBe(sync.pullCacheDir(r, h.root));
    expect(sync.pullCacheDir({ ...r, home: "/elsewhere" }, h.root)).not.toBe(sync.pullCacheDir(r, h.root));
    delete process.env.XDG_CACHE_HOME;
  });

  test("a second pull remaps only what changed", () => {
    makeSession(h.remote, "work/a");
    const b = makeSession(h.remote, "work/b");
    pull();
    const calls = spyStaged();
    expect(pull().totalFiles).toBe(0);
    expect(calls).toEqual([]);
    writeFileSync(b, `${read(b)}more\n`);
    expect(pull().totalFiles).toBe(1);
    expect(calls).toEqual(["s1.jsonl"]);
    expect(read(localOut("work/b")).endsWith("more\n")).toBe(true);
    sync.hooks.staged = () => {};
  });

  test("remote deletion leaves the local copy", () => {
    const a = makeSession(h.remote, "work/a");
    pull();
    unlinkSync(a);
    pull();
    expect(existsSync(join(cacheOf(), "raw", encodePath(`${h.remote}/work/a`), "s1.jsonl"))).toBe(false);
    expect(existsSync(localOut("work/a"))).toBe(true);
  });

  test("a locally deleted or older file is restored", () => {
    makeSession(h.remote, "work/a");
    makeSession(h.remote, "work/b");
    pull();
    unlinkSync(localOut("work/a"));
    writeFileSync(localOut("work/b"), "from a backup\n");
    setMtime(localOut("work/b"), 1_000_000_000);
    expect(pull().totalFiles).toBe(2);
    expect(sessionCwd(localOut("work/a"))).toBe(`${h.local}/work/a`);
    expect(sessionCwd(localOut("work/b"))).toBe(`${h.local}/work/b`);
  });

  test("a rewrite within the same second is merged", () => {
    const a = makeSession(h.remote, "work/a");
    setMtime(a, 1_700_000_000);
    pull();
    writeFileSync(a, `${read(a)}appended in the same second\n`);
    setMtime(a, 1_700_000_000);
    expect(pull().totalFiles).toBe(1);
    expect(read(localOut("work/a"))).toContain("same second");
  });

  test("a mapping change remaps everything", () => {
    makeSession(h.remote, "work/a");
    pull();
    const calls = spyStaged();
    pull({}, localCfg(h.remote, { [`${h.local}/elsewhere`]: `${h.remote}/work` }));
    expect(calls).toEqual(["s1.jsonl"]);
    expect(sessionCwd(localOut("elsewhere/a"))).toBe(`${h.local}/elsewhere/a`);
    sync.hooks.staged = () => {};
  });

  for (const how of ["dry run", "interrupted"]) {
    test(`what a ${how} fetched is merged by the next pull`, () => {
      const a = makeSession(h.remote, "work/a");
      setMtime(a, 1_700_000_000);
      pull();
      writeFileSync(a, `${read(a)}later\n`);
      setMtime(a, 1_700_000_000); // only its size tells: the cache must remember it is unmerged
      if (how === "dry run") {
        expect(pull({ dryRun: true }).totalFiles).toBe(1);
      } else {
        const real = Transport.prototype.rsync;
        Transport.prototype.rsync = function (...args) {
          real.apply(this, args);
          throw new Error("interrupted");
        };
        try {
          expect(() => pull()).toThrow("interrupted");
        } finally {
          Transport.prototype.rsync = real;
        }
      }
      expect(read(localOut("work/a"))).not.toContain("later");
      expect(pull().totalFiles).toBe(1);
      expect(read(localOut("work/a"))).toContain("later");
    });
  }

  test("--verbose still lists newer local files", () => {
    makeSession(h.remote, "work/a");
    pull();
    const mine = localOut("work/a");
    writeFileSync(mine, `${read(mine)}local work\n`);
    setMtime(mine, Math.floor(statSync(mine).mtimeMs / 1000) + 5);
    const report = pull({ verbose: true });
    expect(report.skipped).toEqual([`${encodePath(`${h.local}/work/a`)}/s1.jsonl`]);
    expect(read(mine)).toContain("local work");
  });

  test("selected pulls and --no-cache leave the cache alone", () => {
    makeSession(h.remote, "work/a");
    pull({ projects: [`${h.local}/work/a`] });
    pull({ useCache: false });
    expect(existsSync(localOut("work/a"))).toBe(true);
    expect(existsSync(cacheOf())).toBe(false);
  });

  test("a concurrent pull on one cache is refused", () => {
    makeSession(h.remote, "work/a");
    mkdirSync(cacheOf(), { recursive: true });
    const release = tryLock(join(cacheOf(), "lock"))!;
    try {
      expect(() => pull({ dryRun: true })).toThrow(/another pull/);
    } finally {
      release();
    }
  });

  test("a cache overlapping the session store is refused", () => {
    makeSession(h.remote, "work/a");
    process.env.XDG_CACHE_HOME = join(h.local, ".claude", "projects");
    expect(() => pull()).toThrow(/overlaps/);
    delete process.env.XDG_CACHE_HOME;
  });

  test("a case clash on a folding filesystem drops the cache", () => {
    makeSession(h.remote, "work/a");
    pull();
    const raw = join(cacheOf(), "raw");
    expect(existsSync(raw)).toBe(true);
    const realFolds = sync.hooks.folds;
    const realList = Transport.prototype.listProjects;
    sync.hooks.folds = () => true;
    Transport.prototype.listProjects = function () {
      return [...realList.call(this), "-x-Proj", "-x-proj"];
    };
    try {
      makeSession(h.remote, "work/b");
      pull();
    } finally {
      sync.hooks.folds = realFolds;
      Transport.prototype.listProjects = realList;
    }
    expect(existsSync(localOut("work/b"))).toBe(true);
    expect(existsSync(raw)).toBe(false);
  });

  test("projects that would collide stop the pull, cached or not", () => {
    makeSession(h.remote, "work/a", "s1.jsonl", "first\n");
    makeSession(h.remote, "zzz", "s1.jsonl", "second\n");
    const cfg = localCfg(h.remote, { [`${h.local}/work/a`]: `${h.remote}/zzz` });
    for (const useCache of [true, false]) expect(() => pull({ force: true, useCache }, cfg)).toThrow("so nothing was pulled");
    expect(existsSync(localOut("work/a"))).toBe(false);
  });
});

describe("claude process check", () => {
  test("matches the claude CLI, not claude-sync or other words", () => {
    expect(sync.isClaudeProcess("claude --dangerously-skip-permissions")).toBe(true);
    expect(sync.isClaudeProcess("/opt/homebrew/bin/claude")).toBe(true);
    expect(sync.isClaudeProcess("node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js\nbash")).toBe(false);
    expect(sync.isClaudeProcess("claude-sync pull\n/usr/bin/claudette x")).toBe(false);
  });
  test("sees this machine's processes", () => {
    expect(typeof sync.claudeRunning()).toBe("boolean");
  });
});

describe("[sync] exclude", () => {
  test("excluded projects are neither pushed, pulled, fetched nor refused; a selection still syncs them", () => {
    makeSession(h.local, "work/webshop");
    outsideProject(h.local, "/scratch/agent-1");
    outsideProject(h.remote, "/scratch/agent-2");
    makeSession(h.remote, "work/beta");
    const cfg = localCfg(h.remote);
    cfg.exclude = ["/scratch"];
    expect(push({}, cfg).totalFiles).toBe(1); // no outside-home refusal either
    expect(existsSync(join(h.remote, ".claude", "projects", "-scratch-agent-1"))).toBe(false);
    pull({}, cfg);
    expect(existsSync(join(h.local, ".claude", "projects", "-scratch-agent-2"))).toBe(false);
    expect(existsSync(join(sync.pullCacheDir(cfg.remotes.get("default")!, h.local), "raw", "-scratch-agent-2"))).toBe(false);
    expect(existsSync(localOut("work/beta"))).toBe(true);
    pull({ projects: ["-scratch-agent-2"], force: true }, cfg);
    expect(existsSync(join(h.local, ".claude", "projects", "-scratch-agent-2", "s1.jsonl"))).toBe(true);
  });

  test("a prefix matches whole path components only", () => {
    makeSession(h.local, "work/webshop");
    outsideProject(h.local, "/scratchpad/x");
    const cfg = localCfg(h.remote);
    cfg.exclude = ["/scratch"];
    expect(() => push({}, cfg)).toThrow(/outside the home directory/);
  });
});

const historyLine = (project: string, display = "x") => `${JSON.stringify({ display, project, timestamp: 1 })}\n`;

describe("mappings that don't come back the same", () => {
  const overlapping = () => localCfg(h.remote, { "/opt/src": `${h.remote}/src` });

  test("push stops before anything moves, naming the project and both mappings", () => {
    makeSession(h.local, "src/app");
    makeSession(h.local, "work/webshop");
    expect(() => push({ force: true }, overlapping())).toThrow(
      `1 project(s) would come back from "default" under another path, so nothing was pushed:\n  ${encodePath(`${h.local}/src/app`)} → ${encodePath(`${h.remote}/src/app`)} (${h.local} → ${h.remote}) → -opt-src-app (${h.remote}/src → /opt/src)`,
    );
    expect(existsSync(join(h.remote, ".claude"))).toBe(false);
  });

  test("a full pull stops on it too, before the outside-home check and without --force", () => {
    makeSession(h.remote, "work/webshop");
    outsideProject(h.remote, "/opt/src/app"); // pulls back unchanged, then would push to <remote>/src/app
    expect(() => pull({}, overlapping())).toThrow("so nothing was pulled");
    expect(readdirSync(join(h.local, ".claude", "projects"))).toEqual([]);
  });

  test("a selected pull checks the local path it was given", () => {
    makeSession(h.local, "work/webshop");
    makeSession(h.remote, "src/app"); // would land as /opt/src/app, not the selected <local>/src/app
    expect(() => pull({ projects: [`${h.local}/src/app`] }, overlapping())).toThrow(encodePath(`${h.local}/src/app`));
    expect(existsSync(join(h.local, ".claude", "projects", "-opt-src-app"))).toBe(false);
  });

  test("prompt history entries that wouldn't come back stay on their side, and repeated syncs add nothing", () => {
    makeSession(h.local, "work/webshop");
    makeSession(h.remote, "work/webshop");
    const localHistory = join(h.local, ".claude", "history.jsonl");
    const remoteHistory = join(h.remote, ".claude", "history.jsonl");
    writeFileSync(localHistory, historyLine(`${h.local}/src/app`, "here"));
    writeFileSync(remoteHistory, historyLine("/opt/src/app", "there"));
    expect(push({}, overlapping()).promptHistory?.gained).toBe(0);
    expect(pull({}, overlapping()).promptHistory?.gained).toBe(0);
    expect(read(localHistory)).toBe(historyLine(`${h.local}/src/app`, "here"));
    expect(read(remoteHistory)).toBe(historyLine("/opt/src/app", "there"));
  });
});
