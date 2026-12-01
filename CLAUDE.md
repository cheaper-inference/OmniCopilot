# CLAUDE.md

@AGENTS.md

**Project rules live in [AGENTS.md](AGENTS.md).** The import above loads them. Keep them there and use this file only for Claude Code operating instructions.

## Worktrees in Claude Code

- Use the base already specified by the operator or confirm it before creating the worktree. In interactive sessions, use Claude Code's question tool if confirmation is needed.
- Enter the worktree created from that base. Check the working directory in the Bash tool before editing or running project commands.

## Claude Code subagents

- For a subagent that will use Git, include the worktree path and copy the `git stash` prohibition verbatim from `AGENTS.md` into its task prompt.

## Editor-host verification

- Run terminal checks from the worktree. When opening an Extension Development Host to verify model registration or the connection panel, load the extension from that same worktree.
- For a UI check that requires an editor session you cannot access, record the affected host behavior as pending in the handoff.
