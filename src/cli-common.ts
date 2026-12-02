/** Shared by the command modules: exits, error guards, config, prompts. */

import { homedir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import pkg from "../package.json" with { type: "json" };
import { type Config, ConfigError, defaultConfigPath, load } from "./config.ts";
import { SyncError } from "./scope.ts";
import { TransportError } from "./transport.ts";
import { fail } from "./ui.ts";

export const VERSION: string = pkg.version;

export class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

const KNOWN = [ConfigError, SyncError, TransportError];

export function isKnown(e: unknown): e is Error {
  // mapper validation throws plain Errors with a user-facing message
  return KNOWN.some((k) => e instanceof k) || (e instanceof Error && e.constructor === Error);
}

export function failWith(msg: string): never {
  fail(msg);
  throw new Exit(1);
}

/** Run fn; a known error is printed as "✗ message" and exits 1. */
export function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Exit || !isKnown(e)) throw e;
    return failWith(e.message);
  }
}

let configOverride: string | undefined;
export function setConfigOverride(path: string | undefined): void {
  configOverride = path;
}
export const configPath = () => configOverride ?? process.env.CLAUDE_SYNC_CONFIG ?? defaultConfigPath();
export const localHome = () => process.env.CLAUDE_SYNC_HOME || homedir();
export const projectsOf = (home: string) => join(home, ".claude", "projects");

export function loadConfig(): Config {
  return guard(() => load(configPath()));
}

export async function ask<T>(v: Promise<T>): Promise<Exclude<T, symbol>> {
  const value = await v;
  if (p.isCancel(value)) {
    p.cancel("cancelled — nothing changed");
    throw new Exit(1);
  }
  return value as Exclude<T, symbol>;
}

export const confirm = (message: string, initialValue = true) => ask(p.confirm({ message, initialValue }));
export const text = (message: string, initialValue = "") => ask(p.text({ message, initialValue, defaultValue: initialValue })).then((s) => s.trim());
