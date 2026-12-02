/** Startup banner for `claude-sync init`: no art on a pipe or a narrow terminal. */

import { c, out } from "./ui.ts";

export const LOGO = String.raw`
 ██████╗██╗      █████╗ ██╗   ██╗██████╗ ███████╗    ███████╗██╗   ██╗███╗   ██╗ ██████╗
██╔════╝██║     ██╔══██╗██║   ██║██╔══██╗██╔════╝    ██╔════╝╚██╗ ██╔╝████╗  ██║██╔════╝
██║     ██║     ███████║██║   ██║██║  ██║█████╗█████╗███████╗ ╚████╔╝ ██╔██╗ ██║██║
██║     ██║     ██╔══██║██║   ██║██║  ██║██╔══╝╚════╝╚════██║  ╚██╔╝  ██║╚██╗██║██║
╚██████╗███████╗██║  ██║╚██████╔╝██████╔╝███████╗    ███████║   ██║   ██║ ╚████║╚██████╗
 ╚═════╝╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚═════╝ ╚══════╝    ╚══════╝   ╚═╝   ╚═╝  ╚═══╝ ╚═════╝`.slice(1);

const TAGLINE = "Sync your Claude Code sessions between machines — no cloud, just SSH.";

export function showBanner(version: string): void {
  const width = process.stdout.columns ?? 0;
  const logoWidth = Math.max(...LOGO.split("\n").map((l) => [...l].length));
  if (!process.stdout.isTTY || width < logoWidth) {
    out(`claude-sync v${version}`);
    return;
  }
  out(c(["bold", "yellow"], LOGO));
  out(`${c("bold", "Welcome to claude-sync!")} ${c("dim", `v${version}`)}`);
  out(c("dim", TAGLINE));
  out("");
}
