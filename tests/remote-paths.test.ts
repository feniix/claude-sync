import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { save } from "../src/config.ts";
import { runChecks } from "../src/doctor.ts";
import * as sync from "../src/sync.ts";
import { fetchRemote } from "../src/history-files.ts";
import { remotePathProblem, Transport, TransportError } from "../src/transport.ts";
import { localCfg, makeSession, useHomes } from "./helpers.ts";

const h = useHomes();

describe("remote paths", () => {
  test("remote scripts go to sh -s on stdin, so the login shell never parses them", () => {
    class Fake extends Transport {
      calls: Array<[string, string | undefined]> = [];
      override runSsh(command: string, _timeoutMs?: number, input?: string) {
        this.calls.push([command, input]);
        return { code: 0, stdout: "Welcome to box\nmissing\n", stderr: "", timedOut: false, missing: false };
      }
    }
    const t = new Fake("box", "/home/a");
    expect(fetchRemote(t, "/home/a/.claude/history.jsonl", h.root)).toBeNull(); // the last line answers
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]![0]).toBe("sh -s");
    expect(t.calls[0]![1]).toContain("elif [ -f /home/a/.claude/history.jsonl ]; then echo file;");
  });

  test("plain paths pass; anything that would need quoting is named", () => {
    expect(remotePathProblem("/home/alice-2/.claude/projects/-home-x")).toBeNull();
    expect(remotePathProblem("/home/Alice Smith")).toContain('contains " "');
    expect(remotePathProblem("/home/o'neil")).toContain(`contains "'"`);
    expect(remotePathProblem("/home/josé")).toContain('contains "é"');
  });

  test("an SSH rsync argument is unquoted, and refused when it would need quoting", () => {
    expect(new Transport("box", "/home/a").remoteArg("/home/a/.claude/projects")).toBe("box:/home/a/.claude/projects");
    expect(() => new Transport("box", "/home/a b").remoteArg("/home/a b/x")).toThrow(TransportError);
    expect(new Transport("", "/tmp/a b").remoteArg("/tmp/a b/x")).toBe("/tmp/a b/x"); // local paths never meet a shell
  });

  test("push, pull and doctor refuse that remote before connecting", () => {
    makeSession(h.local, "work/webshop");
    const cfg = localCfg(h.remote);
    cfg.remotes.set("spaced", { name: "spaced", host: "no-such-host.invalid", home: "/home/Alice Smith", mappings: {} });
    expect(() => sync.push(cfg, { remote: "spaced", localHome: h.local })).toThrow('spaced: remote path "/home/Alice Smith" contains " "');
    expect(() => sync.pull(cfg, { remote: "spaced", localHome: h.local })).toThrow("rsync versions disagree");
    const cfgPath = join(h.root, "config.toml");
    save(cfg, cfgPath);
    const home = runChecks(cfgPath, h.local, "spaced").find((ch) => ch.name === "remote home");
    expect(home?.status).toBe("fail");
  });

  test("push --all skips only that remote", async () => {
    makeSession(h.local, "work/webshop");
    const cfg = localCfg(h.remote);
    cfg.remotes.set("spaced", { name: "spaced", host: "no-such-host.invalid", home: "/home/Alice Smith", mappings: {} });
    const cfgPath = join(h.root, "config.toml");
    save(cfg, cfgPath);
    process.env.CLAUDE_SYNC_CONFIG = cfgPath;
    process.env.CLAUDE_SYNC_HOME = h.local;
    let out = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => {
      out += chunk;
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await main(["bun", "claude-sync", "push", "--all", "--yes"])).toBe(1);
    } finally {
      process.stdout.write = write;
      delete process.env.CLAUDE_SYNC_CONFIG;
      delete process.env.CLAUDE_SYNC_HOME;
    }
    expect(out).toContain("transferred 1 file(s)");
    expect(out).toContain("1 remote(s) failed");
  });
});
