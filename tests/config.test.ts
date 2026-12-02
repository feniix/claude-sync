import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumps, emptyConfig, importClaudeHop, load, mergedMappings, missingConfigMessage, parse, parseToml, resolveRemote, save } from "../src/config.ts";

const cfgOf = (toml: string) => parse(parseToml(toml, "test.toml"));

describe("config", () => {
  test("remotes, per-remote mappings over global ones", () => {
    const cfg = cfgOf(`
[remotes.mac]
host = "mac"
home = "/Users/a/"
[remotes.mac.mappings]
"/opt/x" = "/Users/a/x"
[remotes.box]
home = "/srv/a"
[mappings]
"/opt/x" = "/global/x"
"/opt/y" = "/global/y"
[sync]
include_history = true
`);
    expect(cfg.remotes.get("mac")!.home).toBe("/Users/a");
    expect(cfg.remotes.get("box")!.host).toBe("");
    expect(mergedMappings(cfg, "mac")).toEqual({ "/opt/x": "/Users/a/x", "/opt/y": "/global/y" });
    expect(cfg.include_history).toBe(true);
    expect(cfg.include_agents).toBe(false);
  });

  test("validation errors", () => {
    expect(() => cfgOf("[sync]\n")).toThrow(/missing \[remotes\]/);
    expect(() => cfgOf('[remotes."bad name"]\nhome = "/x"\n')).toThrow(/invalid remote name/);
    expect(() => cfgOf('[remotes.a]\nhost = "h"\n')).toThrow(/home is required/);
    expect(() => cfgOf('[remotes.a]\nhome = "rel"\n')).toThrow(/absolute/);
    expect(() => cfgOf('[remotes.a]\nhome = "/x"\n[sync]\ninclude_history = "yes"\n')).toThrow(/true or false/);
    expect(() => cfgOf('[remotes.a]\nhome = "/x"\n[mappings]\n"/p" = "/q"\n"/r" = "/q"\n')).toThrow(/targets must be unique/);
    expect(() => cfgOf('[remotes.a]\nhome = "/x"\n[mappings]\n"/p" = "/x"\n')).toThrow(/equals its home/);
    expect(() => cfgOf("[remotes\n")).toThrow(/invalid TOML/);
  });

  test("resolveRemote", () => {
    const one = cfgOf('[remotes.a]\nhome = "/x"\n');
    expect(resolveRemote(one).name).toBe("a");
    const two = cfgOf('[remotes.a]\nhome = "/x"\n[remotes.b]\nhome = "/y"\n');
    expect(() => resolveRemote(two)).toThrow(/Multiple remotes configured \(a, b\)/);
    expect(() => resolveRemote(two, "c")).toThrow(/unknown remote "c" — available: a, b/);
    expect(() => resolveRemote(emptyConfig())).toThrow(/claude-sync init/);
  });

  test("save and load round trip, quotes and unicode included", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-cfg-"));
    const cfg = cfgOf('[remotes.a]\nhost = "h\\"q"\nhome = "/Users/é"\n[remotes.a.mappings]\n"/mnt/c/x y" = "/Users/é/x"\n');
    cfg.include_skills = true;
    const path = save(cfg, join(dir, "sub", "config.toml"));
    const back = load(path);
    expect(back.remotes.get("a")).toEqual(cfg.remotes.get("a")!);
    expect(back.include_skills).toBe(true);
    expect(dumps(back)).toBe(dumps(cfg));
    const none = emptyConfig();
    expect(() => parse(parseToml(dumps(none), "x"))).not.toThrow();
  });

  test("importClaudeHop: legacy and multi-remote, never overwriting", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-imp-"));
    const legacy = join(dir, "legacy.toml");
    writeFileSync(legacy, '[remote]\nhost = "mac"\nhome = "/Users/a"\n[sync]\ninclude_history = true\n[mappings]\n"/opt/p" = "/Users/a/p"\n');
    const into = emptyConfig();
    expect(importClaudeHop(into, legacy, true)).toEqual(["default"]);
    expect(into.remotes.get("default")!.host).toBe("mac");
    expect(into.include_history).toBe(true);
    expect(into.mappings).toEqual({ "/opt/p": "/Users/a/p" });

    const multi = join(dir, "multi.toml");
    writeFileSync(multi, '[remotes.default]\nhost = "other"\nhome = "/x"\n[remotes.box]\nhost = "box"\nhome = "/home/a"\n');
    expect(importClaudeHop(into, multi, false)).toEqual(["box"]);
    expect(into.remotes.get("default")!.host).toBe("mac");
    expect(() => importClaudeHop(into, join(dir, "missing.toml"), false)).toThrow(/no claude-hop config/);
  });
});

describe("[sync] flags", () => {
  test("include_history defaults to on when the key is left out; explicit values win", () => {
    expect(cfgOf('[remotes.a]\nhome = "/x"\n').include_history).toBe(true);
    expect(cfgOf('[remotes.a]\nhome = "/x"\n[sync]\ninclude_history = false\n').include_history).toBe(false);
    expect(cfgOf('[remotes.a]\nhome = "/x"\n').include_agents).toBe(false);
  });
});

describe("[sync] exclude", () => {
  test("defaults to the temp dirs; a list replaces them", () => {
    expect(cfgOf('[remotes.a]\nhome = "/x"\n').exclude).toEqual(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]);
    expect(cfgOf('[remotes.a]\nhome = "/x"\n[sync]\nexclude = ["/scratch/"]\n').exclude).toEqual(["/scratch"]);
    expect(() => cfgOf('[remotes.a]\nhome = "/x"\n[sync]\nexclude = "/x"\n')).toThrow(/list of absolute paths/);
    expect(() => cfgOf('[remotes.a]\nhome = "/x"\n[sync]\nexclude = ["rel"]\n')).toThrow(/absolute/);
  });
});

describe("missing config", () => {
  test("points at import when claude-hop has a config, else at init", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-miss-"));
    const hop = join(dir, "hop.toml");
    expect(missingConfigMessage(join(dir, "c.toml"), hop)).toBe(`no config at ${join(dir, "c.toml")} — run: claude-sync init`);
    writeFileSync(hop, "");
    expect(missingConfigMessage(join(dir, "c.toml"), hop)).toContain(`run: claude-sync import (found claude-hop's config at ${hop}), or claude-sync init`);
  });

  test("load and doctor use it", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-miss-"));
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
    try {
      expect(() => load(join(dir, "none.toml"))).toThrow(/run: claude-sync init$/);
      mkdirSync(join(dir, "claude-hop"));
      writeFileSync(join(dir, "claude-hop", "config.toml"), "");
      expect(() => load(join(dir, "none.toml"))).toThrow(/claude-sync import/);
    } finally {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
    }
  });
});
