# Changelog

## [0.2.0] - 2026-12-02

- Prompt history (`~/.claude/history.jsonl`) is merged instead of copied:
  both machines' entries are kept, exact duplicates dropped, sorted by
  time. Only `project` is remapped (through the mappings too), no longer
  paths inside the prompt text. Replaces the `claude-history-sync` script.
  Swaps hold Claude Code's own lock on the file. Lines that aren't JSON
  stay where they are on their own machine, as Claude Code keeps them.
- `include_history` is on by default.
- push, pull and diff report how many prompt history entries the other
  side gains. A failed prompt history merge no longer hides the sessions
  that went through: it is reported on its own and the command exits 1.
- `include_history` left out of the config means on, as documented (a
  loaded config used to read it as off).
- An SSH remote whose home would need shell quoting (spaces, quotes,
  non-ASCII) is refused with an explanation, instead of rsync writing to a
  path with literal quotes in it on rsync 3.2.4+.
- A project the mappings would bring back under another path (two paths
  reaching one place on the other side) stops push and pull before
  anything moves, naming it and the mappings involved, instead of being
  duplicated under the other name.
- Commands run on a remote go to `sh` on stdin, so a remote whose login
  shell is fish or csh works.

Upgrading from 0.1.x:

- With explicit mappings not already listed longest first, the first full
  pull compares file contents once (mappings are now kept longest first,
  which changes their record), so it takes longer than usual.
- 0.1.x copied prompt history with paths in the prompt text rewritten, so
  prompts that went through it come back once as near-duplicates.
- Turn prompt history on where `include_history = false` was set to keep
  claude-history-sync in charge, and retire that script.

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
