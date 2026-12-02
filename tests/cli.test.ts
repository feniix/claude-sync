import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, suggestName, VERSION } from "../src/cli.ts";
import { save } from "../src/config.ts";
import { hooks } from "../src/sync.ts";
import { localCfg, makeSession, outsideProject, projectDir, sessionCwd, useHomes } from "./helpers.ts";

const h = useHomes();
let cfgPath = "";

beforeEach(() => {
  cfgPath = join(h.root, "config.toml");
  save(localCfg(h.remote), cfgPath);
  process.env.CLAUDE_SYNC_CONFIG = cfgPath;
  process.env.CLAUDE_SYNC_HOME = h.local;
  process.env.NO_COLOR = "1";
});
afterEach(() => {
  delete process.env.CLAUDE_SYNC_CONFIG;
  delete process.env.CLAUDE_SYNC_HOME;
});

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const write = (chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    return true;
  };
  const [o, e] = [process.stdout.write, process.stderr.write];
  process.stdout.write = write as typeof process.stdout.write;
  process.stderr.write = write as typeof process.stderr.write;
  try {
    const code = await main(["bun", "claude-sync", ...args]);
    return { code, out };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

describe("cli", () => {
  test("--version", async () => {
    expect((await cli("--version")).out.trim()).toBe(VERSION);
  });

  test("status shows the mapping and flags outside-home projects", async () => {
    makeSession(h.local, "work/webshop");
    outsideProject(h.local, "/mnt/c/proj");
    const r = await cli("status");
    expect(r.code).toBe(0);
    expect(r.out).toContain("-Users-tester-work-webshop".replace("tester", "tester"));
    expect(r.out).toContain("outside home");
    expect(r.out).toContain("1 mapping problem(s)");
  });

  test("push then pull round trip", async () => {
    makeSession(h.local, "work/webshop");
    let r = await cli("push", "--yes");
    expect(r.code).toBe(0);
    expect(r.out).toContain("transferred 1 file(s)");
    makeSession(h.remote, "work/beta");
    r = await cli("pull", "--yes");
    expect(r.code).toBe(0);
    expect(sessionCwd(join(projectDir(h.local, "work/beta"), "s1.jsonl"))).toBe(`${h.local}/work/beta`);
    expect((await cli("pull", "--yes")).out).toContain("already in sync");
  });

  test("refuses while Claude Code runs; --force overrides", async () => {
    makeSession(h.local, "work/webshop");
    hooks.claudeRunning = () => true;
    const r = await cli("push");
    expect(r.code).toBe(1);
    expect(r.out).toContain("--force");
    expect((await cli("push", "--force")).code).toBe(0);
  });

  for (const command of ["push", "pull"]) {
    test(`${command}: the outside-home refusal and its snippet reach the CLI`, async () => {
      outsideProject(command === "push" ? h.local : h.remote, "/mnt/c/Users/tasos/proj");
      const r = await cli(command, "--yes");
      expect(r.code).toBe(1);
      expect(r.out).toContain("outside the home directory");
      expect(r.out).toContain("[remotes.default.mappings]");
      expect((await cli(command, "--yes", "--force")).code).toBe(0);
    });
  }

  test("pull reports paths left alone", async () => {
    const theirs = projectDir(h.remote, "work/webshop");
    makeSession(h.remote, "work/webshop");
    mkdirSync(join(theirs, "node"));
    writeFileSync(join(theirs, "node", "x"), "x\n");
    mkdirSync(projectDir(h.local, "work/webshop"), { recursive: true });
    writeFileSync(join(projectDir(h.local, "work/webshop"), "node"), "mine\n");
    const r = await cli("pull", "--yes");
    expect(r.out).toContain("1 path(s) left alone");
  });

  test("encoded project names, a remote name first, typos and unknown options", async () => {
    save(localCfg(h.remote, {}, "mac"), cfgPath);
    makeSession(h.local, "work/webshop");
    makeSession(h.local, "work/beta");
    let r = await cli("push", "mac", "-home-tester-work-beta".replace("-home-tester", `${h.local}`.replace(/[^A-Za-z0-9]/g, "-")), "--yes");
    expect(r.code).toBe(0);
    expect(r.out).toContain("transferred 1 file(s)");
    r = await cli("push", "macc");
    expect(r.code).toBe(1);
    expect(r.out).toContain('did you mean remote "mac"');
    r = await cli("push", "--bogus");
    expect(r.code).toBe(1);
    expect(r.out).toContain("unknown option --bogus");
  });

  test("--all keeps going past a failing remote", async () => {
    const cfg = localCfg(h.remote, {}, "good");
    cfg.remotes.set("bad", { name: "bad", host: "", home: join(h.root, "missing"), mappings: {} });
    save(cfg, cfgPath);
    makeSession(h.remote, "work/beta");
    const r = await cli("pull", "--all", "--yes");
    expect(r.code).toBe(1);
    expect(r.out).toContain("1 remote(s) failed");
    expect(existsSync(projectDir(h.local, "work/beta"))).toBe(true);
  });

  test("diff shows both directions and writes nothing", async () => {
    makeSession(h.local, "work/webshop");
    makeSession(h.remote, "work/beta");
    const r = await cli("diff");
    expect(r.out).toContain("Outgoing");
    expect(r.out).toContain("would transfer 1 file(s)");
    expect(existsSync(projectDir(h.local, "work/beta"))).toBe(false);
    expect(r.code).toBe(0);
  });

  test("diff exits 1 when prompt history can't be merged, after showing both directions", async () => {
    makeSession(h.local, "work/webshop");
    makeSession(h.remote, "work/beta");
    writeFileSync(join(h.remote, ".claude", "history.jsonl"), Buffer.from([0x7b, 0xff, 0x7d, 0x0a])); // not UTF-8
    const r = await cli("diff");
    expect(r.out).toContain("Incoming");
    expect(r.out).toContain("prompt history not merged");
    expect(r.code).toBe(1);
  });

  test("remotes list, rename, remove", async () => {
    expect((await cli("remotes")).out).toContain("default");
    expect((await cli("remotes", "rename", "default", "mac")).code).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toContain("[remotes.mac]");
    expect((await cli("remotes", "rename", "mac", "bad name")).code).toBe(1);
    expect((await cli("remotes", "remove", "mac", "--yes")).out).toContain("no remotes left");
  });

  test("import brings claude-hop's remotes and its pull cache", async () => {
    const hop = join(h.root, "hop.toml");
    writeFileSync(hop, `[remote]\nhost = ""\nhome = "${h.remote}"\n`);
    const r = await cli("import", "--from", hop);
    expect(r.out).toContain("nothing new");
    writeFileSync(hop, `[remotes.box]\nhost = ""\nhome = "${h.root}/box"\n`);
    expect((await cli("import", "--from", hop)).out).toContain("imported 1 remote(s)");
    expect(readFileSync(cfgPath, "utf8")).toContain("[remotes.box]");
  });

  test("doctor runs every check", async () => {
    makeSession(h.local, "work/webshop");
    makeSession(h.remote, "work/webshop");
    const r = await cli("doctor");
    expect(r.out).toContain("config");
    expect(r.out).toContain("local-path mode");
    expect(r.out).toContain("ready to sync");
  });

  test("suggestName", () => {
    expect(suggestName("")).toBe("local");
    expect(suggestName("me@Mac.lan")).toBe("mac");
    expect(suggestName("_x")).toBe("remote");
  });
});

/** One prompt history line for the webshop project under ``home``. */
const entry = (display: string, home: string, timestamp: number) => `${JSON.stringify({ display, project: `${home}/work/webshop`, timestamp })}\n`;

describe("cli rendering", () => {
  test("push without --yes renders the git advisory table", async () => {
    const repo = join(h.local, "work", "webshop");
    mkdirSync(repo, { recursive: true });
    Bun.spawnSync(["git", "-C", repo, "init", "-q"]);
    writeFileSync(join(repo, "f.txt"), "uncommitted\n");
    makeSession(h.local, "work/webshop");
    const r = await cli("push");
    expect(r.code).toBe(0);
    expect(r.out).toContain("remember to git push");
    expect(r.out).toContain(repo);
  });

  test("push and a dry-run pull report prompt history", async () => {
    makeSession(h.local, "work/webshop");
    writeFileSync(join(h.local, ".claude", "history.jsonl"), entry("here", h.local, 2));
    expect((await cli("push", "--yes")).out).toContain("prompt history: added 1 entry");
    writeFileSync(join(h.remote, ".claude", "history.jsonl"), entry("there", h.remote, 1), { flag: "a" });
    expect((await cli("pull", "--yes", "--dry-run")).out).toContain("prompt history: would add 1 entry");
    expect((await cli("push", "--yes")).out).toContain("prompt history: nothing new to add");
  });

  test("a failed prompt history merge exits 1 but still reports the sessions that went", async () => {
    makeSession(h.local, "work/webshop");
    mkdirSync(join(h.remote, ".claude"), { recursive: true });
    writeFileSync(join(h.remote, ".claude", "history.jsonl"), Buffer.from([0x7b, 0xff, 0x7d, 0x0a])); // not UTF-8
    writeFileSync(join(h.local, ".claude", "history.jsonl"), entry("here", h.local, 1));
    const r = await cli("push", "--yes");
    expect(r.code).toBe(1);
    expect(r.out).toContain("transferred 1 file(s)");
    expect(r.out).toContain("prompt history not merged:");
    expect(r.out).toContain("is not valid UTF-8");
    const again = await cli("push", "--yes", "--all");
    expect(again.code).toBe(1);
    expect(again.out).toContain("sessions already in sync");
    expect(again.out).toContain("sessions synced; prompt history not merged");
  });
});
