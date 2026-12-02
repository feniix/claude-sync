/**
 * `claude-sync upgrade`: claude-sync ships as GitHub release binaries that
 * mise installs (github:feniix/claude-sync). Upgrading means moving the
 * version mise pins, which belongs to whoever owns that config, so this
 * reports the newest release and the command to take it.
 */

export const REPO = "feniix/claude-sync";
export const MISE_TOOL = `github:${REPO}`;

/** The newest release tag without its "v", or null when GitHub can't be reached. */
export async function latestVersion(timeoutMs = 10_000): Promise<string | null> {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "claude-sync" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const tag = ((await r.json()) as { tag_name?: string }).tag_name;
    return tag ? tag.replace(/^v/, "") : null;
  } catch {
    return null;
  }
}

const parseVersion = (v: string) => v.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));

/** True if candidate is a newer release than current (dotted integers;
 * anything else compares by inequality). */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if ([...a, ...b].some(Number.isNaN)) return candidate !== current;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

export type Install = "mise" | "source" | "other";

/** How this copy is running: a mise install, from a source checkout, or else. */
export function detectInstall(execPath = process.execPath, argv1 = process.argv[1] ?? ""): Install {
  if (/\/mise\/installs\//.test(execPath)) return "mise";
  if (argv1.endsWith(".ts")) return "source";
  return "other";
}
