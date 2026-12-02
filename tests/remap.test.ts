import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePath, PathMapper, remapTree } from "../src/remap.ts";
import { run } from "../src/proc.ts";
import { setTimesNs } from "../src/libc.ts";

const LOCAL = "/home/alice";
const REMOTE = "/Users/alice";
const push = (m: Record<string, string> = {}) => PathMapper.forPush(LOCAL, REMOTE, m);
const pull = (m: Record<string, string> = {}) => PathMapper.forPull(LOCAL, REMOTE, m);

describe("encodePath", () => {
  test("every non-alphanumeric becomes a dash", () => {
    expect(encodePath("/home/alice/work/web_shop.v2")).toBe("-home-alice-work-web-shop-v2");
    expect(encodePath("/Users/a/Документы")).toBe("-Users-a----------");
  });
});

describe("PathMapper", () => {
  test("remapPath matches whole leading components, longest prefix first", () => {
    const m = PathMapper.forPush("/l", "/r", { "/work": "/srv", "/l/deep": "/x" });
    expect(m.remapPath("/work")).toBe("/srv");
    expect(m.remapPath("/work/app")).toBe("/srv/app");
    expect(m.remapPath("/work:old/app")).toBe("/work:old/app");
    expect(m.remapPath("/mnt//work/app")).toBe("/mnt//work/app");
    expect(m.remapPath("/l/deep/a")).toBe("/x/a");
    expect(m.remapPath("/l/other")).toBe("/r/other");
    expect(m.remapPath("/elsewhere")).toBe("/elsewhere");
  });

  test("a project that would come back under another path is caught", () => {
    const m = PathMapper.forPush("/Users/me", "/home/me", { "/opt/src": "/home/me/src" });
    expect(m.remapPath("/Users/me/src/app")).toBe("/home/me/src/app");
    expect(m.inverted().remapPath("/home/me/src/app")).toBe("/opt/src/app");
    expect(m.returnsDirname(encodePath("/Users/me/src/app"))).toBe(false);
    expect(m.roundTripProblem(encodePath("/Users/me/src/app"))).toBe(
      "-Users-me-src-app → -home-me-src-app (/Users/me → /home/me) → -opt-src-app (/home/me/src → /opt/src)",
    );
    expect(m.remapPathCrossing("/Users/me/src/app")).toBeNull();
    expect(m.returnsDirname(encodePath("/Users/me/work/app"))).toBe(true);
    expect(m.roundTripProblem(encodePath("/Users/me/work/app"))).toBeNull();
    expect(m.returnsDirname(encodePath("/opt/src/app"))).toBe(true);
    expect(m.remapPathCrossing("/opt/src/app")).toBe("/home/me/src/app");
    expect(m.remapPathCrossing("/elsewhere")).toBe("/elsewhere");
    // from the other side: /opt/src/app there is unmapped here, yet would push back as /home/me/src/app
    expect(m.inverted().remapPathCrossing("/opt/src/app")).toBeNull();
  });

  test("pairs are kept longest source first", () => {
    const m = new PathMapper([["/a", "/x"], ["/a/b/c", "/y"], ["/a/b", "/z"]]);
    expect(m.pairs.map(([s]) => s)).toEqual(["/a/b/c", "/a/b", "/a"]);
  });

  test("home remap in text and dirnames", () => {
    expect(push().remapText('{"cwd":"/home/alice/work/webshop"}')).toBe('{"cwd":"/Users/alice/work/webshop"}');
    expect(push().remapDirname("-home-alice-work-webshop")).toBe("-Users-alice-work-webshop");
    expect(push().remapDirname("-home-alice")).toBe("-Users-alice");
    expect(push().remapDirname("-tmp-scratch")).toBe("-tmp-scratch");
  });

  test("specific mappings beat the home fallback; longest source wins", () => {
    const m = push({ "/home/alice/work/webshop": "/Users/alice/projects/webshop", "/home/alice/work": "/Users/alice/w" });
    expect(m.remapText("/home/alice/work/webshop/x")).toBe("/Users/alice/projects/webshop/x");
    expect(m.remapText("/home/alice/work/beta/x")).toBe("/Users/alice/w/beta/x");
    expect(m.remapText('{"f":"/home/alice/other"}')).toBe('{"f":"/Users/alice/other"}');
    expect(m.remapDirname("-home-alice-work-webshop")).toBe("-Users-alice-projects-webshop");
  });

  test("trailing slashes are normalized", () => {
    const m = push({ "/home/alice/work/webshop/": "/Users/alice/projects/webshop/" });
    expect(m.remapText("/home/alice/work/webshop/x")).toBe("/Users/alice/projects/webshop/x");
  });

  test("matches whole path segments only", () => {
    const m = PathMapper.forPush("/home/al", "/Users/al");
    expect(m.remapText('{"cwd":"/home/al/x"}')).toBe('{"cwd":"/Users/al/x"}');
    expect(m.remapText('{"cwd":"/home/alice/x"}')).toBe('{"cwd":"/home/alice/x"}');
    expect(m.remapDirname("-home-al-x")).toBe("-Users-al-x");
    expect(m.remapDirname("-home-alice-x")).toBe("-home-alice-x");
    for (const other of ["/home/alice.bak/x", "/home/alice-old/x", "/home/alice_2/x", "/home/aliceé/x"]) {
      expect(push().remapText(other)).toBe(other);
    }
    expect(push().remapText('{"f":"/backup/home/alice/x"}')).toBe('{"f":"/backup/home/alice/x"}');
    expect(push().remapDirname("-backup-home-alice-x")).toBe("-backup-home-alice-x");
    expect(push().remapText("cwd is /home/alice")).toBe("cwd is /Users/alice");
    expect(push().remapText('"output":"/home/alice\\nnext"')).toBe('"output":"/Users/alice\\nnext"');
  });

  test("single pass: no chained replacement", () => {
    const m = new PathMapper([
      ["/home/alice/a", "/home/alice/b"],
      ["/home/alice/b", "/home/alice/c"],
    ]);
    expect(m.remapText("/home/alice/a")).toBe("/home/alice/b");
    expect(m.remapText("/home/alice/b")).toBe("/home/alice/c");
    const n = push({ "/home/alice/work": "/Users/alice/dev" });
    expect(n.remapText("/home/alice/work/webshop and /home/alice/misc")).toBe("/Users/alice/dev/webshop and /Users/alice/misc");
  });

  test("round trips are the identity", () => {
    const mappings = { "/home/alice/work": "/Users/alice/dev", "/mnt/c/proj": "/Users/alice/proj" };
    const fwd = push(mappings);
    const back = pull(mappings);
    for (const s of ['{"cwd":"/home/alice/work/x"}', "/mnt/c/proj/a /home/alice/b", "unrelated /tmp/x"]) {
      expect(back.remapText(fwd.remapText(s))).toBe(s);
    }
    for (const name of ["-home-alice-work-x", "-mnt-c-proj-a", "-home-alice", "-tmp-x"]) {
      expect(back.remapDirname(fwd.remapDirname(name))).toBe(name);
    }
    expect(push(mappings).inverted().pairs).toEqual(pull(mappings).pairs);
  });

  test("rejects relative, root, and ambiguous mappings", () => {
    expect(() => new PathMapper([["work/webshop", "/Users/alice/webshop"]])).toThrow(/absolute/);
    expect(() => new PathMapper([["/home/alice/webshop", "webshop"]])).toThrow(/absolute/);
    expect(() => new PathMapper([["/", "/x"]])).toThrow(/root/);
    expect(() => new PathMapper([["/a/b", "/x"], ["/a/b/", "/y"]])).toThrow(/ambiguous/);
    expect(() => new PathMapper([["/a/b-c", "/x"], ["/a/b/c", "/y"]])).toThrow(/ambiguous encoded/);
  });

  test("an empty mapper is the identity", () => {
    const m = new PathMapper([]);
    expect(m.remapText("/home/alice/x")).toBe("/home/alice/x");
    expect(m.remapDirname("-home-alice-x")).toBe("-home-alice-x");
  });
});

const SESSION =
  '{"type":"user","cwd":"/home/alice/work/webshop"}\n' +
  '{"type":"assistant","file":"/home/alice/work/webshop/src/main.py"}\n' +
  "malformed line mentioning /home/alice/work/webshop stays a line\n" +
  '{"unicode":"héllo /home/alice/δoc"}\n';

function makeProjects(root: string): string {
  const src = join(root, "projects");
  const webshop = join(src, "-home-alice-work-webshop");
  mkdirSync(join(webshop, "subagents"), { recursive: true });
  writeFileSync(join(webshop, "session-1.jsonl"), SESSION);
  writeFileSync(join(webshop, "notes.txt"), "verbatim /home/alice/work/webshop");
  writeFileSync(join(webshop, "subagents", "agent.jsonl"), SESSION);
  mkdirSync(join(src, "-tmp-scratch"));
  writeFileSync(join(src, "-tmp-scratch", "s.jsonl"), '{"cwd":"/tmp/scratch"}\n');
  writeFileSync(join(src, "stray-root-file"), "not a project dir");
  return src;
}

const tmp = () => mkdtempSync(join(tmpdir(), "cs-remap-"));

describe("remapTree", () => {

  test("remaps dir names and .jsonl contents; other files verbatim", () => {
    const root = tmp();
    const src = makeProjects(root);
    const dest = join(root, "staging");
    remapTree(src, dest, push());
    const out = join(dest, "-Users-alice-work-webshop");
    expect(readFileSync(join(out, "session-1.jsonl"), "utf8")).toBe(SESSION.replaceAll("/home/alice", "/Users/alice"));
    expect(readFileSync(join(out, "subagents", "agent.jsonl"), "utf8")).toBe(SESSION.replaceAll("/home/alice", "/Users/alice"));
    expect(readFileSync(join(out, "notes.txt"), "utf8")).toBe("verbatim /home/alice/work/webshop");
    expect(existsSync(join(dest, "-tmp-scratch", "s.jsonl"))).toBe(true);
    expect(existsSync(join(dest, "stray-root-file"))).toBe(false);
    expect(readdirSync(dest).toSorted()).toEqual(["-Users-alice-work-webshop", "-tmp-scratch"]);
  });

  test("keeps mtimes to the nanosecond, and invalid UTF-8 byte for byte", () => {
    const root = tmp();
    const src = makeProjects(root);
    const f = join(src, "-home-alice-work-webshop", "session-1.jsonl");
    const bad = join(src, "-home-alice-work-webshop", "bad.jsonl");
    const bytes = Buffer.from([...Buffer.from('{"cwd":"/home/alice/work/webshop"}\n'), 0xff, 0xfe, 0x0a]);
    writeFileSync(bad, bytes);
    setTimesNs(f, 1_700_000_000_123_456_789n, 1_700_000_000_123_456_789n);
    const dest = join(root, "staging");
    remapTree(src, dest, push());
    const out = join(dest, "-Users-alice-work-webshop");
    expect(statSync(join(out, "session-1.jsonl"), { bigint: true }).mtimeNs).toBe(1_700_000_000_123_456_789n);
    expect(readFileSync(join(out, "bad.jsonl")).equals(bytes)).toBe(true);
  });

  test("only selected projects, and the source is never modified", () => {
    const root = tmp();
    const src = makeProjects(root);
    const before = run(["ls", "-lR", src]).stdout;
    const dest = join(root, "staging");
    remapTree(src, dest, push(), { only: new Set(["-tmp-scratch"]) });
    expect(readdirSync(dest)).toEqual(["-tmp-scratch"]);
    expect(run(["ls", "-lR", src]).stdout).toBe(before);
  });

  test("symlinks and special files are left out", () => {
    const root = tmp();
    const src = makeProjects(root);
    const webshop = join(src, "-home-alice-work-webshop");
    const secret = join(root, "secret");
    mkdirSync(secret);
    writeFileSync(join(secret, "key.jsonl"), "private\n");
    symlinkSync(join(secret, "key.jsonl"), join(webshop, "link.jsonl"));
    symlinkSync(secret, join(webshop, "linkdir"));
    symlinkSync(secret, join(src, "-home-alice-linked"));
    run(["mkfifo", join(webshop, "pipe.jsonl")]);
    const dest = join(root, "staging");
    remapTree(src, dest, push()); // would block on the FIFO
    const out = join(dest, "-Users-alice-work-webshop");
    for (const name of ["link.jsonl", "linkdir", "pipe.jsonl"]) {
      expect(() => lstatSync(join(out, name))).toThrow();
    }
    expect(existsSync(join(dest, "-Users-alice-linked"))).toBe(false);
  });
});
