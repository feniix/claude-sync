/**
 * Path remapping.
 *
 * Claude Code stores sessions under ~/.claude/projects/<encoded>/, where
 * <encoded> is the project's absolute path with every non-alphanumeric
 * character replaced by "-" (/home/alice/work/webshop becomes
 * -home-alice-work-webshop). The same absolute paths appear inside the
 * session JSONL files (cwd fields, file paths in tool calls). Syncing
 * between machines whose homes differ means rewriting both the directory
 * names and the file contents: ordered, single-pass string substitution.
 */

import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimesNs } from "./libc.ts";

/** Bump when remapped output for the same input and mappings changes. */
export const REMAP_FORMAT = "claude-sync/1";

// A match inside raw JSONL text must not sit inside a longer path segment
// on either side: "/home/al" matches in '"cwd":"/home/al/x"' but not in
// "/home/alice/x" or "/backup/home/al/x". "/" separates segments, so it is
// a valid neighbour; word characters, "." and "-" would extend the segment.
const RAW_PREFIX = String.raw`(?<![\p{L}\p{N}_.\-])`;
const RAW_SUFFIX = String.raw`(?![\p{L}\p{N}_.\-])`;
// Encoded names start with the encoding of the leading "/", so a match can
// only sit at the start; the suffix stops "-home-al" matching "-home-alice".
const ENC_PREFIX = "^";
const ENC_SUFFIX = "(?![A-Za-z0-9])";

/** Encode an absolute path the way Claude Code names project dirs. */
export function encodePath(path: string): string {
  // per UTF-16 unit, as JavaScript (and so Claude Code) does without the u flag
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

function normalize(path: string, what: string): string {
  if (!path.startsWith("/")) throw new Error(`${what} must be an absolute path, got ${JSON.stringify(path)}`);
  const s = path.replace(/\/+$/, "");
  if (!s) throw new Error(`${what} must not be the filesystem root`);
  return s;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);
}

type Compiled = { re: RegExp | null; table: Map<string, string> };

function compile(pairs: Iterable<[string, string]>, prefix: string, suffix: string, space: string): Compiled {
  const table = new Map<string, string>();
  for (const [src, dst] of pairs) {
    const seen = table.get(src);
    if (seen !== undefined && seen !== dst) {
      throw new Error(`ambiguous ${space} mapping: ${JSON.stringify(src)} maps to both ${JSON.stringify(seen)} and ${JSON.stringify(dst)}`);
    }
    table.set(src, dst);
  }
  if (table.size === 0) return { re: null, table };
  // longest first: alternation is ordered, so the most specific mapping wins
  const alts = [...table.keys()].toSorted((a, b) => b.length - a.length);
  return { re: new RegExp(`${prefix}(?:${alts.map(escapeRe).join("|")})${suffix}`, "gu"), table };
}

const showPair = (p: readonly [string, string] | null) => (p ? `${p[0]} → ${p[1]}` : "unmapped");

/**
 * Ordered path replacements for raw text and encoded directory names.
 * One regex pass: each position is rewritten at most once, so one
 * mapping's output is never re-matched by another.
 */
export class PathMapper {
  readonly pairs: ReadonlyArray<readonly [string, string]>;
  private readonly raw: Compiled;
  private readonly enc: Compiled;

  constructor(pairs: Iterable<readonly [string, string]>) {
    const cleaned = [...pairs].map(
      ([s, d]) => [normalize(s, "mapping source"), normalize(d, "mapping target")] as const,
    );
    this.pairs = cleaned.toSorted((a, b) => b[0].length - a[0].length); // longest source first
    this.raw = compile(cleaned as Array<[string, string]>, RAW_PREFIX, RAW_SUFFIX, "path");
    this.enc = compile(
      cleaned.map(([s, d]) => [encodePath(s), encodePath(d)] as [string, string]),
      ENC_PREFIX,
      ENC_SUFFIX,
      "encoded",
    );
  }

  /** Local → remote. Explicit mappings win over the generic home remap. */
  static forPush(localHome: string, remoteHome: string, mappings: Record<string, string> = {}): PathMapper {
    return new PathMapper([...Object.entries(mappings), [localHome, remoteHome]]);
  }

  /** Remote → local: the push mapper with every pair swapped. */
  static forPull(localHome: string, remoteHome: string, mappings: Record<string, string> = {}): PathMapper {
    return PathMapper.forPush(localHome, remoteHome, mappings).inverted();
  }

  inverted(): PathMapper {
    return new PathMapper(this.pairs.map(([s, d]) => [d, s] as const));
  }

  private back: PathMapper | undefined;

  /** The inverse, built once: what the other direction would apply. */
  private get reverse(): PathMapper {
    this.back ??= this.inverted();
    return this.back;
  }

  /** Whether an encoded project name comes back as itself from the other side.
   * Not when two paths reach one place: with "/opt/src" = "/home/me/src",
   * /Users/me/src pushed by the home swap to /home/me/src would pull back
   * as /opt/src. */
  returnsDirname(name: string): boolean {
    return this.reverse.remapDirname(this.remapDirname(name)) === name;
  }

  /** The pair that moves encoded name ``name``, or null. */
  dirnamePair(name: string): readonly [string, string] | null {
    for (const pair of this.pairs) {
      const enc = encodePath(pair[0]);
      if (name === enc || (name.startsWith(enc) && !/[A-Za-z0-9]/.test(name[enc.length]!))) return pair;
    }
    return null;
  }

  /** Why encoded ``name`` doesn't come back as itself, or null when it does. */
  roundTripProblem(name: string): string | null {
    if (this.returnsDirname(name)) return null;
    const there = this.remapDirname(name);
    return `${name} → ${there} (${showPair(this.dirnamePair(name))}) → ${this.reverse.remapDirname(there)} (${showPair(this.reverse.dirnamePair(there))})`;
  }

  /** remapPath for a path that crosses to the other side and must come back as
   * itself; null when it wouldn't (it stays on this side). */
  remapPathCrossing(path: string): string | null {
    const moved = this.remapPath(path);
    return this.reverse.remapPath(moved) === path ? moved : null;
  }

  /** Rewrite every path occurrence in raw text (JSONL contents). */
  remapText(text: string): string {
    const { re, table } = this.raw;
    return re ? text.replace(re, (m) => table.get(m) ?? m) : text;
  }

  /** Rewrite one path by its longest matching prefix, whole components only
   * (``/work`` covers ``/work`` and ``/work/app``, not ``/work:old`` or
   * ``/mnt//work``). For a path field; remapText is for free text. */
  remapPath(path: string): string {
    for (const [src, dst] of this.pairs) {
      if (path === src) return dst;
      if (path.startsWith(`${src}/`)) return dst + path.slice(src.length);
    }
    return path;
  }

  /** Rewrite an encoded project directory name. */
  remapDirname(name: string): string {
    const { re, table } = this.enc;
    return re ? name.replace(re, (m) => table.get(m) ?? m) : name;
  }
}

/** Copy mode bits and times (to the nanosecond) from src to out. */
export function copyStat(src: string, out: string): void {
  const s = statSync(src, { bigint: true });
  chmodSync(out, Number(s.mode & 0o7777n));
  setTimesNs(out, s.atimeNs, s.mtimeNs);
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Copy one text file with path strings rewritten, mode and mtime kept. */
export function remapFile(src: string, out: string, mapper: PathMapper): void {
  const data = readFileSync(src);
  let text: string;
  try {
    text = utf8.decode(data);
  } catch {
    // not valid UTF-8: verbatim beats corrupting it with replacement characters
    copyFile(src, out);
    return;
  }
  writeFileSync(out, mapper.remapText(text));
  copyStat(src, out);
}

export function copyFile(src: string, out: string): void {
  copyFileSync(src, out);
  copyStat(src, out);
}

/** A directory that is not a symlink to one. */
export function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type Wanted = (src: string, out: string) => boolean;

/**
 * Copy a projects tree into destRoot, renaming each project directory and
 * rewriting path strings inside every .jsonl file. ``only`` limits the copy
 * to the named project directories; ``wanted(src, out)`` can leave files
 * out (directories are always created). When several projects remap to one
 * directory, the last in sorted order provides a file they share.
 *
 * Only real directories and regular files are copied: symlinks are never
 * followed and, like special files, are left out. srcRoot is not modified;
 * mtimes are kept so a later ``rsync -u`` merge keeps the newer side.
 */
export function remapTree(
  srcRoot: string,
  destRoot: string,
  mapper: PathMapper,
  opts: { only?: Set<string>; wanted?: Wanted } = {},
): void {
  mkdirSync(destRoot, { recursive: true });
  const files = new Map<string, string>(); // output -> source
  const projects = readdirSync(srcRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .toSorted();
  for (const name of projects) {
    if (opts.only && !opts.only.has(name)) continue;
    const target = join(destRoot, mapper.remapDirname(name));
    const walk = (dir: string, out: string): void => {
      mkdirSync(out, { recursive: true });
      const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => cmp(a.name, b.name));
      for (const e of entries) {
        if (e.isDirectory()) walk(join(dir, e.name), join(out, e.name));
        else if (e.isFile()) files.set(join(out, e.name), join(dir, e.name));
      }
    };
    walk(join(srcRoot, name), target);
  }
  for (const [out, src] of files) {
    if (opts.wanted && !opts.wanted(src, out)) continue;
    if (src.endsWith(".jsonl")) remapFile(src, out, mapper);
    else copyFile(src, out);
  }
}

export function cmp(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
