import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clusterPrefixes, findOutsideHome, isOutsideHome, recoverPath } from "../src/projects.ts";
import { PathMapper } from "../src/remap.ts";

function project(root: string, name: string, lines: string[]): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "s.jsonl"), `${lines.join("\n")}\n`);
  return d;
}

describe("projects", () => {
  test("recoverPath trusts only a cwd that encodes to the name", () => {
    const root = mkdtempSync(join(tmpdir(), "cs-proj-"));
    expect(recoverPath(project(root, "-mnt-c-x", ["not json", '{"cwd":"/mnt/c/x"}']))).toEqual(["/mnt/c/x", false]);
    expect(recoverPath(project(root, "-mnt-c-y", ['{"cwd":"/elsewhere"}']))).toEqual([null, true]);
    expect(recoverPath(project(root, "-mnt-c-z", ['{"type":"user"}']))).toEqual([null, false]);
  });

  test("isOutsideHome", () => {
    const m = PathMapper.forPush("/home/a", "/Users/a", { "/opt/p": "/Users/a/p" });
    expect(isOutsideHome("-home-a-x", "/home/a", m)).toBe(false);
    expect(isOutsideHome("-home-a", "/home/a", m)).toBe(false);
    expect(isOutsideHome("-opt-p-x", "/home/a", m)).toBe(false);
    expect(isOutsideHome("-mnt-c-x", "/home/a", m)).toBe(true);
    expect(isOutsideHome("-home-ab-x", "/home/a", m)).toBe(true);
  });

  test("findOutsideHome sorts projects into validated, undetermined and ambiguous", () => {
    const root = mkdtempSync(join(tmpdir(), "cs-proj-"));
    project(root, "-mnt-c-x", ['{"cwd":"/mnt/c/x"}']);
    project(root, "-opt-none", ['{"type":"user"}']);
    project(root, "-opt-mismatch", ['{"cwd":"/wrong"}']);
    project(root, "-home-a-ok", ['{"cwd":"/home/a/ok"}']);
    const r = findOutsideHome(root, "/home/a", PathMapper.forPush("/home/a", "/Users/a"));
    expect([...r.validated]).toEqual([["-mnt-c-x", "/mnt/c/x"]]);
    expect(r.undetermined).toEqual(["-opt-none"]);
    expect(r.ambiguous).toEqual(["-opt-mismatch"]);
    expect(r.names).toEqual(["-mnt-c-x", "-opt-mismatch", "-opt-none"]);
  });

  test("clusterPrefixes groups by the first two components", () => {
    expect(clusterPrefixes(["/mnt/c/Users/t/a", "/mnt/c/Users/t/b", "/opt/x/y"])).toEqual(["/mnt/c/Users/t", "/opt/x/y"]);
  });
});
