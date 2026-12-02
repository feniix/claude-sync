# AGENTS.md

claude-sync syncs Claude Code sessions (`~/.claude/projects`) between machines over SSH and rsync, remapping home paths. TypeScript on Bun, released as a mise `github:` tool. Started as a rewrite of claude-hop (Python), so the user's own setup and other repos may still call it that.

README.md is the source of truth for commands, config and the **safety model**. Read its Safety model section before changing anything that writes into `~/.claude`.

## Invariants

Every change keeps these; each one has tests in `tests/sync.test.ts` or `tests/remap.test.ts`:

- Session dirs only grow. rsync into them runs with `-u` and `-rlt`; `--delete` belongs to the pull cache mirror alone.
- A path whose type differs between the two sides (file vs dir vs symlink) stays as it is on the receiving side and is reported.
- Pulls hold the store lock (`~/.claude/.claude-sync-pull.lock`) and recheck for Claude Code right before merging.
- Remapping touches only text that is a whole path: `PathMapper` in `src/remap.ts` anchors on path-character boundaries.
- Prompt history is merged, never copied: both sides' entries are kept, and only `project` is remapped, under Claude Code's `history.jsonl.lock` (`tests/history.test.ts`).
- A project that would come back from the other side as another path stops the sync before anything moves.

## Scope

Use the terms in `GLOSSARY.md` (session, session store, prompt history, remote, mapping, pull cache) in code, docs and CLI output. Decisions a reader might second-guess are in `docs/adr/`: auto-memory stays in dotfiles (`claude-memory-sync`, on git), and prompt history is merged on this machine so remotes need only `sh` and `rsync`.

## Tests

`bun test`, `bunx tsc --noEmit` and `bun run lint` all pass before every commit (`mise x --` in front when bun isn't on PATH).

`.oxlintrc.json` follows evie-kit's rules (`~/src/spantree/evie-kit`) using oxlint's built-in rules: files up to 300 lines and functions up to complexity 15, both lifted for tests. On top of evie-kit, the `suspicious` and `perf` categories are errors too; `pedantic` and `style` stay off as noise. An intended `await` in a loop gets `// oxlint-disable-next-line no-await-in-loop -- <why>`. evie-kit's own `evie-sonar` plugin isn't copied here (its repo is private), so `complexity` stands in for its cognitive-complexity rule. When a file grows past the limit, split it by responsibility, as `sync.ts` and `cli.ts` were, rather than adding an override.

Tests run against throwaway homes, never the real `~/.claude` or `~/.cache`. Build each test on `useHomes()` from `tests/helpers.ts`. It gives a fake local home and a local-path remote (`host = ""`, real rsync, no SSH), stubs `hooks.claudeRunning`, and points caches at the fake home. Use `localCfg()` for configs: it clears `exclude`, because the temp dir the test homes live in is excluded by default. When probing by hand, set `CLAUDE_SYNC_HOME` and `CLAUDE_SYNC_CONFIG` to scratch paths.

`hooks` in `src/hooks.ts` (`claudeRunning`, `now`, `folds`, `staged`) is the seam for stubbing; `src/sync.ts` re-exports it. Detecting Claude Code uses `ps -axo args=` because `pgrep` sees no processes inside the macOS sandbox.

CLI tests in `tests/cli.test.ts` call `main()` in-process and capture its output. Cover interactive paths too (no `--yes`): a bug in the git-state table once only showed up there.

## Release

1. Bump `version` in `package.json` and add a dated section at the top of `CHANGELOG.md`.
2. `bun run build`: tarballs for darwin-arm64, linux-x64 and linux-arm64, plus `SHA256SUMS`, in `dist/`. Unpack one and check `--version`.
3. Commit as `claude-sync X.Y.Z`, then add a signed tag `vX.Y.Z` (`git tag -s`). Push `main` and the tag.
4. `gh release create vX.Y.Z dist/*.tar.gz dist/SHA256SUMS`. mise finds assets by the name `claude-sync-<ver>-<os>-<arch>.tar.gz`, so keep that name.
5. Update `"github:feniix/claude-sync"` in `~/dotfiles/mise/config.toml`, commit it as `mise: claude-sync X.Y.Z`, push, and run `mise install` on both machines (feniixhq: `ssh feniixhq`, pull dotfiles first).

Commit subjects are plain sentences, with no co-author or "Generated with" trailers.
