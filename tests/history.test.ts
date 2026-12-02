import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeEntries, parseEntries, pushHistory } from "../src/history.ts";
import { PathMapper } from "../src/remap.ts";
import * as sync from "../src/sync.ts";
import { type RsyncOptions, Transport } from "../src/transport.ts";
import { localCfg, makeSession, useHomes } from "./helpers.ts";

const h = useHomes();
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

  test("lines are written back as they were unless their project moves", () => {
    const raw = '{"display":"x","id":9007199254740993,"project":"/l/a","timestamp":1}';
    const unmoved = parseEntries(`${raw}\n`, "a");
    expect(mergeEntries([], unmoved).text).toBe(`${raw}\n`);
    const moved = parseEntries(`${raw}\n`, "a", PathMapper.forPush("/l", "/r"));
    expect(JSON.parse(mergeEntries([], moved).text).project).toBe("/r/a");
  });

  test("a line that isn't JSON stops the merge", () => {
    expect(() => parseEntries(`${line("a", "/p", 1)}{oops\n`, "/h/history.jsonl")).toThrow("/h/history.jsonl line 2 is not JSON");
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
    expect(report.promptHistory).toBe(3);
    expect(entries(localFile())).toEqual([
      { display: `fix ${h.remote}/work/webshop/a.ts`, pastedContents: {}, project: `${h.local}/work/webshop`, timestamp: 1 } as never,
      { display: "here", pastedContents: {}, project: `${h.local}/work/webshop`, timestamp: 2 } as never,
      { display: "mapped", pastedContents: {}, project: "/data/etl", timestamp: 3 } as never,
      { display: "unmapped", pastedContents: {}, project: "/opt/elsewhere", timestamp: 4 } as never,
    ]);
    expect(readFileSync(`${localFile()}.bak`, "utf8")).toBe(line("here", `${h.local}/work/webshop`, 2));
  });

  test("a dry run counts and writes nothing; a bad remote line changes nothing", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/x`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/x`, 1));
    expect(pull({ dryRun: true }).promptHistory).toBe(1);
    expect(entries(localFile()).map((e) => e.display)).toEqual(["here"]);
    writeFileSync(remoteFile(), "not json\n");
    const report = pull();
    expect(report.promptHistoryError).toContain("line 1 is not JSON");
    expect(report.promptHistory).toBeNull();
    expect(entries(localFile()).map((e) => e.display)).toEqual(["here"]);
  });

  test("entries under excluded folders merge too; a selection skips prompt history", () => {
    sessions();
    writeFileSync(remoteFile(), line("scratch", "/tmp/agent-1", 1));
    const cfg = localCfg(h.remote);
    cfg.exclude = ["/tmp"];
    expect(pull({ projects: [`${h.local}/work/webshop`] }, cfg).promptHistory).toBeNull();
    expect(existsSync(localFile())).toBe(false);
    expect(pull({}, cfg).promptHistory).toBe(1);
    expect(entries(localFile())[0]!.project).toBe("/tmp/agent-1");
  });
});

describe("push", () => {
  test("adds this machine's entries to the remote's, and a push after a pull adds nothing", () => {
    sessions();
    writeFileSync(localFile(), line("here", `${h.local}/work/webshop`, 2));
    writeFileSync(remoteFile(), line("there", `${h.remote}/work/webshop`, 1));
    expect(push().promptHistory).toBe(1);
    expect(entries(remoteFile()).map((e) => [e.display, e.project])).toEqual([
      ["there", `${h.remote}/work/webshop`],
      ["here", `${h.remote}/work/webshop`],
    ]);
    expect(existsSync(`${remoteFile()}.bak`)).toBe(true);
    expect(pull().promptHistory).toBe(1);
    expect(push().promptHistory).toBe(0);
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
    const gained = pushHistory(t, h.local, PathMapper.forPush(h.local, h.remote), h.root, false);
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
