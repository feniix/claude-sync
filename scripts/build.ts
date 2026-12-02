/**
 * Compile release binaries into dist/: one per target, each packed as
 * claude-sync-<version>-<os>-<arch>.tar.gz (the names mise's github backend
 * matches), plus SHA256SUMS. `bun scripts/build.ts --local` builds only the
 * host target, as dist/claude-sync.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const TARGETS = [
  ["bun-darwin-arm64", "darwin", "arm64"],
  ["bun-linux-x64", "linux", "x64"],
  ["bun-linux-arm64", "linux", "arm64"],
] as const;

const dist = join(import.meta.dir, "..", "dist");
const entry = join(import.meta.dir, "..", "src", "main.ts");

function compile(target: string | null, outfile: string): void {
  const args = ["bun", "build", entry, "--compile", "--minify", "--sourcemap", "--outfile", outfile];
  if (target) args.push(`--target=${target}`);
  const r = Bun.spawnSync(args, { stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

if (process.argv.includes("--local")) {
  compile(null, join(dist, "claude-sync"));
  process.exit(0);
}

const sums: string[] = [];
for (const [target, os, arch] of TARGETS) {
  const name = `claude-sync-${pkg.version}-${os}-${arch}`;
  const dir = join(dist, name);
  mkdirSync(dir);
  compile(target, join(dir, "claude-sync"));
  const tarball = `${name}.tar.gz`;
  const r = Bun.spawnSync(["tar", "--no-xattrs", "-czf", tarball, "-C", name, "claude-sync"], {
    cwd: dist,
    stderr: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (r.exitCode !== 0) process.exit(1);
  rmSync(dir, { recursive: true });
  // oxlint-disable-next-line no-await-in-loop -- targets build one after another
  const digest = createHash("sha256").update(await Bun.file(join(dist, tarball)).bytes()).digest("hex");
  sums.push(`${digest}  ${tarball}`);
}
writeFileSync(join(dist, "SHA256SUMS"), `${sums.join("\n")}\n`);
console.log(sums.join("\n"));
