/**
 * Config: named [remotes.<name>] tables, each with host and home and an
 * optional [remotes.<name>.mappings] table merged over the global
 * [mappings] (per-remote wins). host = "" selects local-path mode, where
 * home is a directory on this machine.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse as parseTomlText, stringify } from "smol-toml";

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SYNC_FLAGS = ["include_history", "include_agents", "include_skills"] as const;
type SyncFlag = (typeof SYNC_FLAGS)[number];

export class ConfigError extends Error {}

export type Remote = {
  name: string;
  host: string; // SSH alias or hostname; "" = local-path mode
  home: string;
  mappings: Record<string, string>; // this remote's own
};

export type Config = {
  remotes: Map<string, Remote>;
  mappings: Record<string, string>; // global
  /** Path prefixes whose projects are never synced unless named explicitly. */
  exclude: string[];
} & Record<SyncFlag, boolean>;

/** Agent scratch dirs: sessions there can't be resumed on another machine. */
export const DEFAULT_EXCLUDE = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

export function emptyConfig(): Config {
  return {
    remotes: new Map(),
    mappings: {},
    exclude: [...DEFAULT_EXCLUDE],
    include_history: true,
    include_agents: false,
    include_skills: false,
  };
}

function xdg(variable: string, fallback: string): string {
  const base = process.env[variable];
  return base && isAbsolute(base) ? base : join(homedir(), fallback);
}

export function defaultConfigPath(): string {
  return join(xdg("XDG_CONFIG_HOME", ".config"), "claude-sync", "config.toml");
}

export function claudeHopConfigPath(): string {
  return join(xdg("XDG_CONFIG_HOME", ".config"), "claude-hop", "config.toml");
}

/** Global mappings overlaid with the remote's own; per-remote wins. */
export function mergedMappings(cfg: Config, name: string): Record<string, string> {
  return { ...cfg.mappings, ...cfg.remotes.get(name)?.mappings };
}

/** Explicit name wins; a sole remote is used silently; anything else names the options. */
export function resolveRemote(cfg: Config, name?: string | null): Remote {
  const names = [...cfg.remotes.keys()].join(", ");
  if (cfg.remotes.size === 0) throw new ConfigError("no remotes configured — run: claude-sync init");
  if (name == null) {
    if (cfg.remotes.size === 1) return [...cfg.remotes.values()][0]!;
    throw new ConfigError(`Multiple remotes configured (${names}). Specify one, or use --all.`);
  }
  const remote = cfg.remotes.get(name);
  if (!remote) throw new ConfigError(`unknown remote ${JSON.stringify(name)} — available: ${names}`);
  return remote;
}

export function load(path: string = defaultConfigPath()): Config {
  if (!existsSync(path)) throw new ConfigError(missingConfigMessage(path));
  return parse(parseToml(readFileSync(path, "utf8"), path));
}

/** What to run when there is no config: import when claude-hop has one. */
export function missingConfigMessage(path: string, hop: string = claudeHopConfigPath()): string {
  if (existsSync(hop)) return `no config at ${path} — run: claude-sync import (found claude-hop's config at ${hop}), or claude-sync init`;
  return `no config at ${path} — run: claude-sync init`;
}

export function parseToml(text: string, path: string): Record<string, unknown> {
  try {
    return parseTomlText(text) as Record<string, unknown>;
  } catch (e) {
    throw new ConfigError(`invalid TOML in ${path}: ${(e as Error).message}`);
  }
}

function isTable(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parse(data: Record<string, unknown>): Config {
  const table = data.remotes;
  if (table === undefined) throw new ConfigError("missing [remotes] table");
  if (!isTable(table)) throw new ConfigError("[remotes] must be a table");
  const cfg: Config = { ...emptyConfig(), ...parseSync(data), mappings: parseMappings(data.mappings ?? {}, "[mappings]") };
  for (const [name, t] of Object.entries(table)) {
    if (!NAME_RE.test(name)) {
      throw new ConfigError(`invalid remote name ${JSON.stringify(name)} — use letters, digits, '-' and '_', starting with a letter or digit`);
    }
    cfg.remotes.set(name, parseRemote(name, t, `[remotes.${name}]`));
  }
  for (const name of cfg.remotes.keys()) validateMerged(cfg, name);
  return cfg;
}

export function parseRemote(name: string, t: unknown, where: string): Remote {
  if (!isTable(t)) throw new ConfigError(`${where} must be a table`);
  const host = t.host ?? "";
  if (typeof host !== "string") throw new ConfigError(`${where}.host must be a string`);
  const home = t.home;
  if (typeof home !== "string" || !home) throw new ConfigError(`${where}.home is required`);
  return {
    name,
    host,
    home: normalizeAbs(home, `${where}.home`),
    mappings: parseMappings(t.mappings ?? {}, `${where}.mappings`),
  };
}

export function parseSync(data: Record<string, unknown>): Record<SyncFlag, boolean> & { exclude: string[] } {
  const sync = data.sync ?? {};
  if (!isTable(sync)) throw new ConfigError("[sync] must be a table");
  const flags = { exclude: [...DEFAULT_EXCLUDE] } as Record<SyncFlag, boolean> & { exclude: string[] };
  if (sync.exclude !== undefined) {
    if (!Array.isArray(sync.exclude) || sync.exclude.some((e) => typeof e !== "string")) {
      throw new ConfigError("sync.exclude must be a list of absolute paths");
    }
    flags.exclude = sync.exclude.map((e: string) => normalizeAbs(e, `sync.exclude entry ${JSON.stringify(e)}`));
  }
  const defaults = emptyConfig();
  for (const key of SYNC_FLAGS) {
    const value = sync[key] ?? defaults[key];
    if (typeof value !== "boolean") throw new ConfigError(`sync.${key} must be true or false`);
    flags[key] = value;
  }
  return flags;
}

export function parseMappings(raw: unknown, where: string): Record<string, string> {
  if (!isTable(raw)) throw new ConfigError(`${where} must be a table`);
  const out: Record<string, string> = {};
  for (const [src, dst] of Object.entries(raw)) {
    if (typeof dst !== "string") throw new ConfigError(`${where}: mapping for ${JSON.stringify(src)} must be a string path`);
    const s = normalizeAbs(src, `${where} source ${JSON.stringify(src)}`);
    const d = normalizeAbs(dst, `${where} target ${JSON.stringify(dst)}`);
    if (s in out) throw new ConfigError(`${where}: duplicate mapping source ${JSON.stringify(s)}`);
    out[s] = d;
  }
  return out;
}

/** The mappings a remote actually uses must be invertible for pull. */
export function validateMerged(cfg: Config, name: string): void {
  const remote = cfg.remotes.get(name)!;
  const seen = new Map<string, string>();
  for (const [src, dst] of Object.entries(mergedMappings(cfg, name))) {
    const other = seen.get(dst);
    if (other !== undefined) {
      throw new ConfigError(
        `remote ${JSON.stringify(name)}: mapping targets must be unique — ${JSON.stringify(dst)} is the target of both ${JSON.stringify(other)} and ${JSON.stringify(src)} (pull could not tell them apart)`,
      );
    }
    if (dst === remote.home) {
      throw new ConfigError(`remote ${JSON.stringify(name)}: mapping target ${JSON.stringify(dst)} equals its home (pull could not tell them apart)`);
    }
    seen.set(dst, src);
  }
}

export function dumps(cfg: Config): string {
  const remotes: Record<string, unknown> = {};
  for (const r of cfg.remotes.values()) {
    remotes[r.name] = { host: r.host, home: r.home, ...(Object.keys(r.mappings).length ? { mappings: r.mappings } : {}) };
  }
  const sync = { ...Object.fromEntries(SYNC_FLAGS.map((f) => [f, cfg[f]])), exclude: cfg.exclude };
  return stringify({ remotes, sync, mappings: cfg.mappings });
}

export function save(cfg: Config, path: string = defaultConfigPath()): string {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, dumps(cfg));
  renameSync(tmp, path);
  return path;
}

export function normalizeAbs(path: string, what: string): string {
  if (!path.startsWith("/")) throw new ConfigError(`${what} must be an absolute path, got ${JSON.stringify(path)}`);
  const s = path.replace(/\/+$/, "");
  if (!s) throw new ConfigError(`${what} must not be the filesystem root`);
  return s;
}

/**
 * Read a claude-hop config (either its multi-remote [remotes] format or the
 * legacy single [remote] table) and merge it into ``into``: remotes and
 * global mappings it doesn't have yet are added, nothing is overwritten.
 * Returns the names of the remotes added.
 */
export function importClaudeHop(into: Config, path: string, fresh: boolean): string[] {
  if (!existsSync(path)) throw new ConfigError(`no claude-hop config at ${path}`);
  const data = parseToml(readFileSync(path, "utf8"), path);
  let source: Config;
  if (data.remote !== undefined && data.remotes === undefined) {
    source = { ...emptyConfig(), ...parseSync(data), mappings: parseMappings(data.mappings ?? {}, "[mappings]") };
    source.remotes.set("default", parseRemote("default", data.remote, "[remote]"));
  } else {
    source = parse(data);
  }
  const added: string[] = [];
  for (const [name, remote] of source.remotes) {
    if (into.remotes.has(name)) continue;
    into.remotes.set(name, remote);
    added.push(name);
  }
  for (const [s, d] of Object.entries(source.mappings)) {
    if (!(s in into.mappings)) into.mappings[s] = d;
  }
  if (fresh) for (const f of SYNC_FLAGS) into[f] = source[f];
  for (const name of into.remotes.keys()) validateMerged(into, name);
  return added;
}
