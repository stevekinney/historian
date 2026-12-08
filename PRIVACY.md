# Historian privacy

Historian is a Lost Gradient plugin for local project history.

## What Historian saves

Historian preserves the complete host transcript of every session it records: the conversation, each subagent's conversation, stored tool results, and workflow files. The preserved copy holds the host's exact bytes. It is compressed, kept inside the project's archive, and readable only by your user account. Prompts, commands, file contents, and tool output appear in it as the host wrote them, including any credential a tool printed.

Historian also stores selected lifecycle events with bounded, redacted excerpts, tool names and outcomes, project paths, and session and worktree identifiers, along with notes, process reviews, and images saved through Historian. Redaction and excluded paths apply to those excerpts and to what leaves the archive. They do not alter the preserved transcript. Review an export before sharing it, and treat the archive directory itself as sensitive.

Historian preserves sessions only in projects where it is installed and enabled. It does not copy other projects' transcripts. `manage backfill` imports a transcript folder only when you name it. Codex keeps every project's sessions in the same folders, so a Codex backfill opens each session file there to read the directory it ran in from its first line, expanding a compressed file in memory to do so, and copies only the sessions that ran in this project. A compressed session it keeps is expanded into a private temporary folder, which is removed when the backfill ends.

The archive is a SQLite database on the user's machine. Linked Git worktrees share an archive. Independent clones use separate archives. The default location is `~/.local/share/historian/projects/`. Set `HISTORIAN_DATA_DIRECTORY` to choose another location.

## Model calls and sharing

Historian keeps the archive on the machine where it runs. Historian sends no model request of its own, and the background synthesis of earlier releases is removed along with its daily allowance. An explicit request to review history, such as a retrospective, decision map, timeline, or guide, brings redacted archive evidence into the host conversation, where the host's model and data settings apply. Decisions the session finds there are recorded in the archive only after Historian checks each quote against its source.

Historian stores observed token counts, model and effort labels, and verified session relationships when the host provides them. Usage reports read the project archive and can run after the host exits. Codex capture reads a bounded local session-file tail and retains normalized usage metadata.

Historian writes requested exports inside the local archive. Image inclusion is an explicit export choice. Review exported HTML, Markdown, and JSON before sharing them with other people.

The Codex desktop timeline reads recent project entries and linked evidence through the local Historian MCP server. Historian sends that data to the panel in MCP result metadata. The model-facing tool result reports the entry count.

## Capture and deletion

Claude Code installation through the release installer uses project scope. Codex registers the plugin at user scope and prompts for hook trust. Review those settings before enabling capture. Historian supports project-level pause and resume, path exclusions, and a manual capture profile.

Archive records have no automatic expiration. Pausing an archive stops transcript preservation along with capture. Use `manage purge <archive-id>` to remove the selected project's observations, preserved transcripts, image bytes, and saved reviews and leave capture paused for that archive. Host transcripts and exported files have their own retention and deletion controls. See the [installation and archive controls](./README.md) for the available settings.
