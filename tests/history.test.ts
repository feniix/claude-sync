import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeEntries, parseEntries, pushHistory } from "../src/history.ts";
import { PathMapper } from "../src/remap.ts";
import * as sync from "../src/sync.ts";
import { type RsyncOptions, Transport } from "../src/transport.ts";
import { localCfg, makeSession, useHomes } from "./helpers.ts";

const h = useHomes();
const lockWait = sync.hooks.historyLockWaitMs;
afterEach(() => {
  sync.hooks.historyLockWaitMs = lockWait;
});
const localFile = () => join(h.local, ".claude", "history.jsonl");
const remoteFile = () => join(h.remote, ".claude", "history.jsonl");
const line = (display: string, project: string, timestamp: number) => `${JSON.stringify({ display, pastedContents: {}, project, timestamp })}\n`;
const entries = (path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { display: string; project: string; timestamp: number });
const pull = (o: sync.PullOptions = {}, cfg = localCfg(h.remote)) => sync.pull(cfg, { localHome: h.local, ...o });
const push = (o: sync.PushOptions = {}, cfg = localCfg(h.remote)) => sync.push(cfg, { localHome: h.local, ...o });

/** Staged prompt history files left in ``dir``. */
const stray = (dir: string) => readdirSync(dir).filter((n) => n.startsWith("history.jsonl.claude-sync-"));

/** Both sides with a session, so push and pull have something to do. */
function sessions(): void {
  makeSession(h.local, "work/webshop");
  makeSession(h.remote, "work/webshop");
}

describe("merging entries", () => {
  test("keeps both sides, drops exact duplicates, sorts by time", () => {
    const ours = parseEntries(line("b", "/p", 2) + line("d", "/p", 4), "ours");
    const theirs = parseEntries(line("a", "/p", 1) + line("b", "/p", 2) + line("c", "/p", 3), "theirs");
    const { text, gained } = mergeEntries(ours, theirs);
    expect(gained).toBe(2);
    expect(text.split("\n").filter(Boolean).map((l) => JSON.parse(l).display)).toEqual(["a", "b", "c", "d"]);
  });

  test("the same entry with its keys in another order is a duplicate", () => {
    const a = parseEntries('{"display":"x","timestamp":1,"project":"/p"}\n', "a");
    const b = parseEntries('{"project":"/p","timestamp":1,"display":"x"}\n', "b");
    expect(mergeEntries(a, b).gained).toBe(0);
  });

  test("lines keep their bytes; a moved project is replaced in place", () => {
    const raw = '{"display":"x ","id":9007199254740993,"project":"/l/a","timestamp":1}  ';
    expect(mergeEntries([], parseEntries(`${raw}\n`, "a")).text).toBe(`${raw}\n`);
    const moved = parseEntries(`${raw}\n`, "a", PathMapper.forPush("/l", "/r"));
    expect(mergeEntries([], moved).text).toBe(`${raw.replace('"/l/a"', '"/r/a"')}\n`);
  });

  test("lines that aren't JSON stay where they are on their own side, sealed, and never cross", () => {
    const ours = parseEntries(`${line("a", "/p", 1)}{"display":"hal\n${line("c", "/p", 3)}[1]\n{"display":"torn`, "ours");
    const theirs = parseEntries(`${line("b", "/p", 2)}{oops\n`, "theirs");
    const { text, gained, unreadable } = mergeEntries(ours, theirs);
    expect(text).toBe(`${line("a", "/p", 1)}{"display":"hal\n${line("b", "/p", 2)}${line("c", "/p", 3)}[1]\n{"display":"torn\n`);
    expect([gained, unreadable]).toEqual([1, 4]);
  });
});

describe("pull", () => {
  test("adds the remote's entries, moving only project, through the mappings", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/work/webshop`, 2));
    writeFileSync(
      remoteFile(),
      line(`fix ${h.remote}/work/webshop/a.ts`, `${h.remote}/work/webshop`, 1) + line("mapped", "/srv/data/etl", 3) + line("unmapped", "/opt/elsewhere", 4),
    );
    const report = pull({}, localCfg(h.remote, { "/data/etl": "/srv/data/etl" }));
    expect(report.promptHistory?.gained).toBe(3);
    expect(entries(localFile())).toEqual([
      { display: `fix ${h.remote}/work/webshop/a.ts`, pastedContents: {}, project: `${h.local}/work/webshop`, timestamp: 1 } as never,
      { display: "here", pastedContents: {}, project: `${h.local}/work/webshop`, timestamp: 2 } as never,
      { display: "mapped", pastedContents: {}, project: "/data/etl", timestamp: 3 } as never,
      { display: "unmapped", pastedContents: {}, project: "/opt/elsewhere", timestamp: 4 } as never,
    ]);
    expect(readFileSync(`${localFile()}.bak`, "utf8")).toBe(line("here", `${h.local}/work/webshop`, 2));
  });

  test("a dry run counts and writes nothing; a remote line that isn't JSON stays there", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    expect(pull({ dryRun: true }).promptHistory?.gained).toBe(1);
    expect(entries(localFile()).map((e) => e.display)).toEqual(["here"]);
    writeFileSync(remoteFile(), "not json\n");
    const report = pull();
    expect(report.promptHistoryError).toBeNull();
    expect(report.promptHistory).toEqual({ gained: 0, unreadable: 1 });
    expect(readFileSync(localFile(), "utf8")).toBe(line("here", `${h.local}/x`, 2));
  });

  test("entries under excluded folders merge too; a selection skips prompt history", () => {
    sessions();
    writeFileSync(remoteFile(), line("scratch", "/tmp/agent-1", 1));
    const cfg = localCfg(h.remote);
    cfg.exclude = ["/tmp"];
    expect(pull({ projects: [`${h.local}/work/webshop`] }, cfg).promptHistory).toBeNull();
    expect(existsSync(localFile())).toBe(false);
    expect(pull({}, cfg).promptHistory?.gained).toBe(1);
    expect(entries(localFile())[0]!.project).toBe("/tmp/agent-1");
  });
});

describe("push", () => {
  test("adds this machine's entries to the remote's, and a push after a pull adds nothing", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/work/webshop`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/work/webshop`, 1));
    expect(push().promptHistory?.gained).toBe(1);
    expect(entries(remoteFile()).map((e) => [e.display, e.project])).toEqual([
      ["there", `${h.remote}/work/webshop`],
      ["here", `${h.remote}/work/webshop`],
    ]);
    expect(existsSync(`${remoteFile()}.bak`)).toBe(true);
    expect(pull().promptHistory?.gained).toBe(1);
    expect(push().promptHistory?.gained).toBe(0);
  });

  test("merges again when the remote file grows during the swap", () => {
    mkdirSync(join(h.remote, ".claude"), { recursive: true });
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    class Racing extends Transport {
      raced = false;
      override rsync(src: string, dst: string, o: RsyncOptions = {}): string[] {
        if (!this.raced && dst.includes(".claude-sync-")) {
          this.raced = true; // Claude Code on the remote adds a prompt mid-swap
          writeFileSync(remoteFile(), line("late", `${h.remote}/x`, 3), { flag: "a" });
        }
        return super.rsync(src, dst, o);
      }
    }
    const t = new Racing("", h.remote);
    const { gained } = pushHistory(t, h.local, PathMapper.forPush(h.local, h.remote), h.root, false);
    expect(t.raced).toBe(true);
    expect(gained).toBe(1);
    expect(entries(remoteFile()).map((e) => e.display)).toEqual(["there", "here", "late"]);
  });

  test("leaves no staged files behind", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    push();
    pull();
    expect(stray(join(h.remote, ".claude"))).toEqual([]);
    expect(stray(join(h.local, ".claude"))).toEqual([]);
  });
});

describe("failures leave prompt history alone and are reported", () => {
  test("a failed backup on the remote stops the swap; sessions still went through", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    mkdirSync(join(`${remoteFile()}.bak`, "in-the-way"), { recursive: true }); // rm -f can't remove it
    makeSession(h.local, "work/new");
    const report = push();
    expect(report.totalFiles).toBe(1);
    expect(report.promptHistoryError).toContain("could not replace");
    expect(readFileSync(remoteFile(), "utf8")).toBe(line("there", `${h.remote}/x`, 1));
    expect(stray(join(h.remote, ".claude"))).toEqual([]);
  });

  test("a history path that isn't a regular file is refused, on either side", () => {
    sessions();
    const real = join(h.root, "shared-history.jsonl");
    writeFileSync(real, line("shared", `${h.local}/x`, 1));
    symlinkSync(real, localFile());
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 2));
    expect(pull().promptHistoryError).toContain("is not a regular file");
    expect(readFileSync(real, "utf8")).toBe(line("shared", `${h.local}/x`, 1));
    rmSync(localFile());
    writeFileSync(localFile(), line("mine", `${h.local}/x`, 3));
    rmSync(remoteFile());
    mkdirSync(remoteFile());
    expect(push().promptHistoryError).toContain("is not a regular file");
  });
});

describe("files", () => {
  test("an unfinished last line stays, sealed with a newline, on its own side only", () => {
    sessions();
    const half = '{"display":"hal';
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2) + half);
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1) + half);
    expect(pull().promptHistory).toEqual({ gained: 1, unreadable: 2 });
    expect(readFileSync(localFile(), "utf8")).toBe(`${line("there", `${h.local}/x`, 1)}${line("here", `${h.local}/x`, 2)}${half}\n`);
    expect(push().promptHistory?.gained).toBe(1); // "here" goes over; neither half line does
    expect(readFileSync(remoteFile(), "utf8")).toBe(`${line("there", `${h.remote}/x`, 1)}${half}\n${line("here", `${h.remote}/x`, 2)}`);
  });

  test("invalid UTF-8 stops the merge instead of being replaced", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), Buffer.concat([Buffer.from('{"display":"'), Buffer.from([0xff]), Buffer.from('","timestamp":1}\n')]));
    expect(pull().promptHistoryError).toContain("is not valid UTF-8");
    expect(readFileSync(localFile(), "utf8")).toBe(line("here", `${h.local}/x`, 2));
  });

  test("a local .bak in the way is reported, and the pull still finishes", () => {
    sessions();
    makeSession(h.remote, "work/new");
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    mkdirSync(join(`${localFile()}.bak`, "in-the-way"), { recursive: true });
    const report = pull();
    expect(report.promptHistoryError).toContain("history.jsonl.bak is not a regular file");
    expect(report.totalFiles).toBeGreaterThan(0);
    expect(readFileSync(localFile(), "utf8")).toBe(line("here", `${h.local}/x`, 2));
    expect(stray(join(h.local, ".claude"))).toEqual([]);
  });
});

const lockOf = (file: string) => `${file}.lock`;

describe("Claude Code's lock", () => {
  test("a held lock makes the swap wait, then give up, on either side", () => {
    sync.hooks.historyLockWaitMs = 200;
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    mkdirSync(lockOf(localFile()));
    expect(pull().promptHistoryError).toContain("stayed locked");
    expect(readFileSync(localFile(), "utf8")).toBe(line("here", `${h.local}/x`, 2));
    expect(existsSync(lockOf(localFile()))).toBe(true); // not ours to remove
    mkdirSync(lockOf(remoteFile()));
    expect(push().promptHistoryError).toContain("stayed locked");
    expect(readFileSync(remoteFile(), "utf8")).toBe(line("there", `${h.remote}/x`, 1));
    expect(existsSync(lockOf(remoteFile()))).toBe(true);
    expect(stray(join(h.remote, ".claude"))).toEqual([]);
  });

  test("a stale lock is cleared, as Claude Code clears it, and ours is released", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    const old = Date.now() / 1000 - 60;
    for (const f of [localFile(), remoteFile()]) {
      mkdirSync(lockOf(f));
      utimesSync(lockOf(f), old, old);
    }
    expect(pull().promptHistory?.gained).toBe(1);
    expect(push().promptHistory?.gained).toBe(1);
    expect(existsSync(lockOf(localFile()))).toBe(false);
    expect(existsSync(lockOf(remoteFile()))).toBe(false);
  });
});
