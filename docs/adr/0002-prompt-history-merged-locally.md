# Prompt history is merged on this machine, for both sides

Prompt history (`~/.claude/history.jsonl`) is one file both machines add to, so it is merged line by line instead of copied: entries from both sides are kept, exact duplicates dropped, and the result sorted by time. `pull` merges the remote's prompt history into this machine's. `push` computes the remote's merged file here too, uploads it to a temp file, and swaps it in over SSH only if the remote file is still the size it was when fetched, retrying otherwise.

The alternative, used by the `claude-history-sync` script this replaces, runs a copy of the tool on the remote to merge there. That would make claude-sync a requirement on every remote, where today a remote needs only `sh` and `rsync`. Keeping that property is worth a merge that runs on one side and a size check that stands in for a lock.
