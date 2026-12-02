# Changelog

## [0.1.2] - 2026-12-02

- `push` no longer crashes after transferring when a project repo has
  uncommitted or unpushed work: the git warning table draws again.

## [0.1.1] - 2026-12-02

- With no config, every command (doctor included) suggests
  `claude-sync import` when claude-hop has a config, instead of only `init`.

## [0.1.0] - 2026-12-02

First release: claude-hop 0.4.0's commands and config model in TypeScript
on Bun, plus:

- A pull cache per remote: warm pulls transfer and remap only what changed.
- Merge safety: type conflicts left alone and listed, no symlinks or special
  files, existing modes kept, one pull per store, Claude Code rechecked
  before the merge, backups never overwritten, mapping changes compared by
  content once.
- `[sync] exclude`, defaulting to the temp dirs agents work in.
- The outside-home refusal and its mapping snippet actually reach the CLI.
- `import` takes claude-hop's config (and, with `--move-cache`, its pull cache).
- The Claude Code check uses `ps`, which sees processes where `pgrep` can't.
- Release binaries for mise's github backend.
