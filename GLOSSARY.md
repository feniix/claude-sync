# claude-sync

Keeps one person's Claude Code work resumable across their machines by moving it between them over SSH.

## Language

**Session**:
One Claude Code conversation, kept as a transcript file inside its project's folder.
_Avoid_: transcript (except for the file itself), conversation, chat

**Session store**:
The folder of all projects' sessions on one machine (`~/.claude/projects`).
_Avoid_: projects dir, sessions folder

**Project**:
The working directory a session was started in, identified in the session store by its path with every non-alphanumeric character turned into `-`.
_Avoid_: repo, workspace

**Prompt history**:
The list of prompts typed on one machine, which Claude Code recalls with ↑ and Ctrl-R (`~/.claude/history.jsonl`).
_Avoid_: history (on its own), command history

**Remote**:
Another machine, or a local folder standing in for one, that this machine syncs with.
_Avoid_: host (that is only its SSH address), server, peer

**Mapping**:
A pair of path prefixes saying where a folder on one machine lives on the other, applied on top of the home folder swap.
_Avoid_: rewrite rule, alias

**Pull cache**:
This machine's private copy of a remote's session store, kept between full pulls so the next one moves only what changed.
_Avoid_: mirror, local copy
