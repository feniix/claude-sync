/**
 * The command line. Logic lives in sync/transport/remap/config; this
 * module and the cli-* ones parse arguments, prompt, and render output.
 *
 * Environment hooks (tests use them):
 *   CLAUDE_SYNC_CONFIG  config file path (same as --config)
 *   CLAUDE_SYNC_HOME    treat this directory as the local home
 */

import { Command, Option } from "commander";
import { configPath, Exit, failWith, guard, loadConfig, localHome, setConfigOverride, VERSION } from "./cli-common.ts";
import { addRemoteTo, importCommand, initCommand, printRemotes, removeRemote, renameRemote } from "./cli-setup.ts";
import { diffCommand, pullCommand, pushCommand, statusCommand } from "./cli-sync.ts";
import { runChecks } from "./doctor.ts";
import { c, dim, ok, out } from "./ui.ts";
import { detectInstall, isNewer, latestVersion, MISE_TOOL } from "./upgrade.ts";

export { VERSION } from "./cli-common.ts";
export { suggestName } from "./cli-setup.ts";

function doctorCommand(remote: string | undefined): void {
  const checks = guard(() => runChecks(configPath(), localHome(), remote));
  const icon = { ok: c("green", "✓"), warn: c("yellow", "⚠"), fail: c("red", "✗") };
  const width = Math.max(...checks.map((ch) => ch.name.length));
  for (const ch of checks) out(`${icon[ch.status]} ${c("bold", ch.name.padEnd(width))}  ${ch.detail}`);
  const failed = checks.filter((ch) => ch.status === "fail").length;
  if (failed) failWith(c("red", `${failed} check(s) failed`));
  out(c("green", "✓ ready to sync"));
}

async function upgradeCommand(): Promise<void> {
  out(dim("checking GitHub for the latest release…"));
  const latest = await latestVersion();
  if (latest === null) failWith("could not reach GitHub — try again later");
  if (!isNewer(latest, VERSION)) {
    ok(`already up to date (v${VERSION})`);
    return;
  }
  out(`v${latest} is available (this is v${VERSION})`);
  switch (detectInstall()) {
    case "mise":
      out(`update the pin in your mise config, or run: ${c("bold", `mise use -g ${MISE_TOOL}@${latest}`)}`);
      break;
    case "source":
      out("this is a source checkout — update it with git pull");
      break;
    default:
      out(`install it with: ${c("bold", `mise use -g ${MISE_TOOL}@${latest}`)}`);
  }
}

const ARGS_HELP = "optional remote name (when several are configured), then project selectors — paths (e.g. '.') or encoded names from status; default: all projects";

export function buildProgram(): Command {
  const program = new Command("claude-sync")
    .description("Sync Claude Code sessions between machines over SSH — no cloud.")
    .version(VERSION, "--version", "print the version and exit")
    .option("-c, --config <path>", "config file (default: ~/.config/claude-sync/config.toml)")
    .hook("preAction", (cmd) => {
      setConfigOverride(cmd.opts().config);
    })
    .showHelpAfterError();

  program.command("init").description("interactive setup: SSH host, connection test, remote-home detection").action(initCommand);

  program
    .command("import")
    .description("bring in claude-hop's remotes and mappings (nothing already here is overwritten)")
    .option("--from <path>", "claude-hop config (default: ~/.config/claude-hop/config.toml)")
    .option("--move-cache", "also move claude-hop's pull caches over, so the first pull needs no transfer")
    .action(importCommand);

  program.command("status").description("show local projects and the name each gets on the remote").argument("[remote]").action(statusCommand);

  const syncCommand = (name: string, description: string) =>
    program
      .command(name)
      .description(description)
      .argument("[args...]", ARGS_HELP)
      .option("--all", "sync every configured remote; keep going if one fails")
      .option("-n, --dry-run", "show what would sync")
      .option("-y, --yes", "answer yes to prompts")
      .option("--force", "sync even if Claude Code is running, and projects outside the home unchanged")
      .option("-v, --verbose", "list files skipped because the destination was newer")
      .allowUnknownOption();

  syncCommand("push", "send local sessions to a remote (merge, newer file wins)")
    .option("--quiet-git", "skip the unpushed-git-work advisory")
    .action(pushCommand);
  syncCommand("pull", "fetch a remote's sessions and merge them in (merge, newer file wins)")
    .addOption(new Option("--no-cache", "fetch everything again instead of using the pull cache"))
    .action(pullCommand);

  program
    .command("diff")
    .description("show what would sync in each direction, without writing anything")
    .argument("[args...]", ARGS_HELP)
    .allowUnknownOption()
    .action(diffCommand);

  program.command("doctor").description("check SSH, rsync, config, and local state").argument("[remote]", "check one remote (default: all)").action(doctorCommand);
  program.command("upgrade").description("check for a newer release").action(upgradeCommand);

  const remotes = program.command("remotes").description("see and manage the remotes this machine syncs with");
  remotes
    .command("list", { isDefault: true })
    .description("show configured remotes")
    .option("--check", "probe each remote over SSH")
    .action((o: { check?: boolean }) => printRemotes(Boolean(o.check)));
  remotes
    .command("add")
    .description("add a remote with the wizard")
    .argument("<name>")
    .action(async (name: string) => addRemoteTo(loadConfig(), name, configPath()));
  remotes
    .command("remove")
    .description("remove a remote from the config")
    .argument("<name>")
    .option("-y, --yes", "skip the confirmation")
    .action((name: string, o: { yes?: boolean }) => removeRemote(name, Boolean(o.yes)));
  remotes.command("rename").description("rename a remote").argument("<old>").argument("<new>").action(renameRemote);
  return program;
}

export async function main(argv = process.argv): Promise<number> {
  try {
    await buildProgram().exitOverride().parseAsync(argv);
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    const code = (e as { exitCode?: number; code?: string }).exitCode;
    if (typeof code === "number") return code; // commander: help, version, usage errors
    throw e;
  }
}
