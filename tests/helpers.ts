import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import { type Config, emptyConfig } from "../src/config.ts";
import { encodePath } from "../src/remap.ts";
import { hooks } from "../src/sync.ts";

export const OLD = 1_600_000_000;
export const NEW = 1_700_000_000;

/** A fake local home and a fake remote home (local-path mode), and no real
 * Claude Code or cache in sight. Call inside a describe or at top level. */
export function useHomes(): { local: string; remote: string; root: string } {
  const ctx = { local: "", remote: "", root: "" };
  const saved = { running: hooks.claudeRunning, now: hooks.now, xdg: process.env.XDG_CACHE_HOME };
  beforeEach(() => {
    ctx.root = realpathSync(mkdtempSync(join(tmpdir(), "cs-test-")));
    ctx.local = join(ctx.root, "home", "tester");
    ctx.remote = join(ctx.root, "Users", "tester");
    mkdirSync(join(ctx.local, ".claude", "projects"), { recursive: true });
    mkdirSync(ctx.remote, { recursive: true });
    hooks.claudeRunning = () => false;
    delete process.env.XDG_CACHE_HOME; // caches land under the fake home
  });
  afterEach(() => {
    hooks.claudeRunning = saved.running;
    hooks.now = saved.now;
    if (saved.xdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = saved.xdg;
    rmSync(ctx.root, { recursive: true, force: true });
  });
  return ctx;
}

export function projectDir(home: string, rel: string): string {
  return join(home, ".claude", "projects", encodePath(`${home}/${rel}`));
}

/** A fake session for a project at <home>/<rel>. */
export function makeSession(home: string, rel: string, name = "s1.jsonl", extra = ""): string {
  const dir = projectDir(home, rel);
  mkdirSync(dir, { recursive: true });
  const f = join(dir, name);
  writeFileSync(f, `${JSON.stringify({ cwd: `${home}/${rel}` })}\n${extra}`);
  return f;
}

export function outsideProject(home: string, cwd: string, name = encodePath(cwd)): string {
  const d = join(home, ".claude", "projects", name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "s1.jsonl"), `${JSON.stringify({ cwd })}\n`);
  return d;
}

export function localCfg(remoteHome: string, mappings: Record<string, string> = {}, name = "default"): Config {
  const cfg = emptyConfig();
  cfg.exclude = []; // test homes live under the default excludes (the temp dir)
  cfg.remotes.set(name, { name, host: "", home: remoteHome, mappings });
  return cfg;
}

export function sessionCwd(path: string): string {
  return JSON.parse(readFileSync(path, "utf8").split("\n")[0]!).cwd;
}
