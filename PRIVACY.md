# Historian privacy

Historian is a Lost Gradient plugin for local project history. This document describes the behavior of version `0.1.4`.

## What Historian saves

Historian stores selected lifecycle events, bounded and redacted prompt and assistant excerpts, tool names and outcomes, project paths, and session and worktree identifiers. It also stores notes, process reviews, and images saved through Historian. Redaction reduces exposure to known credential patterns and excluded paths. Review the evidence before sharing it.

The archive is a SQLite database on the user's machine. Linked Git worktrees share an archive. Independent clones use separate archives. The default location is `~/.local/share/historian/projects/`. Set `HISTORIAN_DATA_DIRECTORY` to choose another location.

## Model calls and sharing

Historian keeps the archive on the machine where it runs. The Claude Code Mod can send selected excerpts through Claude's classification and completion APIs to synthesize decisions. The default budget is 20 automatic model requests per project per day. Set `automaticRequestsPerDay` to `0` to disable those automatic requests. An explicit request to review history can bring archive evidence into the host conversation, where the host's model and data settings apply.

Historian writes exports locally when requested. Image inclusion is an explicit export choice. Review exported HTML, Markdown, and JSON before sharing them with other people.

The Codex desktop timeline reads recent project entries and linked evidence through the local Historian MCP server. Historian sends that data to the panel in MCP result metadata. The model-facing tool result reports the entry count.

## Capture and deletion

Claude Code installation through the release installer uses project scope. Codex registers the plugin at user scope and prompts for hook trust. Review those settings before enabling capture. Historian supports project-level pause and resume, path exclusions, and a manual capture profile.

Archive records have no automatic expiration. Use `manage purge <archive-id>` to remove the selected project's observations, image bytes, and saved reviews and leave capture paused for that archive. Host transcripts and exported files have their own retention and deletion controls. See the [installation and archive controls](./README.md) for the available settings.
