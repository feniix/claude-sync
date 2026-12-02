# claude-sync

Sync Claude Code sessions (`~/.claude/projects`) between machines over SSH
and rsync, rewriting the absolute paths in them so `claude --resume` finds
them on the other side. No cloud, no accounts.

A TypeScript (Bun) reimplementation of
[claude-hop](https://github.com/SeiduTakizawa/Claude-hop), with a pull cache
and a stricter merge.

## Why paths need rewriting

Claude Code names each project's session directory after the project's
absolute path, every non-alphanumeric character turned into `-`
(`/home/alice/work/shop` → `-home-alice-work-shop`), and the session JSONL
inside repeats those paths (`cwd`, file paths in tool calls). Copied as is
from `/home/alice` to `/Users/alice`, nothing resumes. claude-sync rewrites
both, directory names and contents, in one pass per file.

## Install

```sh
mise use -g github:feniix/claude-sync
```

Release binaries: macOS arm64, Linux x64 and arm64. Needs `rsync` on both
machines and `ssh` with key auth to the other one. From source: `bun
src/main.ts` (Bun 1.4.5+).

## Use

```sh
claude-sync init              # SSH host, connection test, remote home detection
claude-sync import            # or: take remotes and mappings from claude-hop
claude-sync status            # how each local project maps onto the remote
claude-sync push              # send local sessions
claude-sync pull              # fetch the remote's sessions
claude-sync diff              # what would move each way
claude-sync doctor            # SSH, rsync, clocks, config, coverage, cache
claude-sync remotes [list --check | add | remove | rename]
```

`push`/`pull` take an optional remote name, then project selectors (paths
like `.`, or encoded names from `status`; put `--` before an encoded name
when it is the first argument), or `--all` for every remote. Flags:
`--dry-run`, `--yes`, `--force`, `--verbose`; `pull --no-cache`;
`push --quiet-git`.

## Config

`~/.config/claude-sync/config.toml` (`$XDG_CONFIG_HOME` honoured;
`--config` or `CLAUDE_SYNC_CONFIG` override it):

```toml
[remotes.mac]
host = "mac"              # SSH alias or host; "" means a local directory
home = "/Users/alice"

[remotes.mac.mappings]    # this remote only, over the global ones
"/mnt/c/work" = "/Users/alice/work"

[sync]
include_history = true    # prompt history (~/.claude/history.jsonl), merged
include_agents = false    # ~/.claude/agents, verbatim
include_skills = false    # ~/.claude/skills, verbatim
exclude = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]

[mappings]                # every remote
```

Projects outside the home need a mapping, or `push`/`pull` refuse them
with a snippet to paste (`--force` sends them unchanged). Projects under
`exclude` (default: the temp dirs coding agents work in, whose sessions
can't be resumed elsewhere) are not synced unless named explicitly; setting
`exclude` replaces the default list.

Two paths can reach one place on the other side: with
`"/opt/src" = "/home/me/src"`, `/Users/me/src/app` also pushes to
`/home/me/src/app` by the home swap, and would pull back as `/opt/src/app`.
If a project being synced is one of them, `push`/`pull` stop before
anything moves and name it with the mappings involved (`--force` doesn't
override this); `status` marks it. Give the clashing path its own mapping,
or drop the one that reaches it. A prompt history entry for such a path
stays on its own machine.

An SSH remote's `home` may use only letters, digits and `@ % + = : , . / -
_`. rsync 3.2.4 and later escape a remote path for the remote shell
themselves, while older versions and openrsync (macOS's `/usr/bin/rsync`)
pass it as is, so no one way of quoting works for both. `init` refuses
other characters, `doctor` flags them, and `push`/`pull` skip that remote
(the others still sync with `--all`).

## Prompt history

Prompt history (`~/.claude/history.jsonl`, what ↑ and Ctrl-R recall) is
one file both machines add to, so it is merged, never copied: `pull` adds
the remote's entries to this machine's, `push` adds this machine's to the
remote's. Exact duplicates are dropped and the result is sorted by time, so
a push and a pull leave both sides with every prompt. When nothing is new,
the file is left as it is.

Only an entry's `project` is remapped, by whole leading path components
(home and mappings; left as is when nothing covers it), never the prompt
text; every other byte of a line is kept. An entry whose `project` would
come back from the other side as another path isn't sent.

Both merges run on this machine, so the remote needs only `sh` and
`rsync`. The merged file replaces the old one under Claude Code's own lock
(`history.jsonl.lock`), only if the old one hasn't changed since it was
read, and after keeping it as `history.jsonl.bak`. Claude Code holds that
lock while adding a prompt; one added during a swap waits a moment, or is
written after it, so none is lost.

A line that isn't JSON (damaged, or half-written when Claude Code crashed)
is kept where it is, as Claude Code keeps it, and never sent to the other
side; a half-written last line gets its newline, so the next prompt starts
on a line of its own. The command says how many such lines it left. A file
that isn't valid UTF-8, or a `history.jsonl` that isn't a regular file,
stops the merge and changes nothing; the sessions still sync, and the
command reports the failure and exits 1.

Removing prompts doesn't carry over: prompts one machine dropped (Claude
Code's `cleanupPeriodDays` pruning, or `claude purge` of a project) come
back from the other on the next merge. Purge a project on both machines.
A selection of projects skips prompt history; `include_history = false`
turns it off.

## Safety model

- **Merge, never clobber.** Writes to session dirs go through `rsync -u`:
  the newer file wins, nothing is deleted. Newer is compared to the second:
  copies written within the same second count as equally new, and the
  incoming one is taken if its size differs.
- **Types are respected.** A path that is a file on one side and a
  directory or symlink on the other is left alone and listed. Symlinks and
  special files (FIFOs) from the other side are never copied or followed.
  Modes of existing files and directories never change (`-rlt`, not `-a`).
- **Not alongside Claude Code.** It flushes sessions on exit, so syncing
  mid-session misses work. Checked before starting and again right before
  a pull merges; `--force` overrides.
- **One pull at a time** per session store (a lock in `~/.claude`).
- **First-pull backup.** The first pull into existing sessions offers a
  tarball in `~/.claude/backups/` (asked before anything is fetched).
- **Mapping changes are caught.** After a full pull with different
  mappings, the merge compares contents once, so files whose remapped size
  and mtime didn't change still get the new paths.

## Pull cache

A pull of everything keeps a mirror of the remote's sessions in
`$XDG_CACHE_HOME/claude-sync/pull/<host>-<hash>/` (default `~/.cache`).
The next pull transfers only what changed on the remote and remaps only the
files the merge could take, so a pull with little to do takes about a
second instead of minutes. `--delete` is used for that mirror only, never a
session dir; deleting the cache is always safe. Selected projects and
`--no-cache` skip it, and so does a case-insensitive cache facing remote
names that differ only in case. `claude-sync import --move-cache` adopts
claude-hop's cache, so the first pull needs no transfer.

## Development

```sh
bun install
bun test                  # temp homes, local-path remotes, real rsync
bunx tsc --noEmit
bun scripts/build.ts      # release tarballs + SHA256SUMS in dist/
```

Linux and macOS only: locks use `flock(2)` and mtimes are copied with
`utimensat(2)`, both through `bun:ffi`.
