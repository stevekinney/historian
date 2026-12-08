# Historian release notes

## Unreleased

- Fix notes, decisions, and searches failing with `historian_context_unavailable` after `/cd` into another project in Claude Code. The host keeps Historian's server running across the switch, so the server now works in the project that issued the host's single-use binding. A request still reads and writes only that one project.

## 0.2.0

- Preserve each recorded session's complete host transcript in the project archive, including subagent transcripts, stored tool results, and workflow files. The copy is verbatim and compressed. Pause stops it and purge removes it.
- Import earlier sessions with `manage backfill <transcript-directory>`. For Codex, name its session folders and add `codex`: Historian keeps only the sessions that ran in this project, reads compressed files, and uses the session IDs the hooks record.
- `manage status` reports preserved sessions, files, and bytes.
- Index every prompt, reply, command, edit, commit, pull request, question, answer, subagent, and failure from the preserved transcripts, with the directory and branch where each happened. `manage index rebuild` rebuilds the index from the preserved files.
- Search the full record with the `search_events` MCP tool: full-text search with filters for kind, actor, tool, outcome, repository, directory, branch, agent, session, and time, and pagination to the end of the history. Open one event in full with `get_event`. Results are redacted. The archive is not.
- Export a project timeline with `/historian:timeline`: activity by hour, with every commit, pull request, merge, note, and failure marked and linked to its event.
- Export a step-by-step record of how a project was built with `/historian:build-guide`: one step for each request, citing its commands, changes, questions, and commits.
- Export an obstacle review with `/historian:obstacle-review`: failures grouped by cause, commands that failed repeatedly, files reworked, interruptions, and denied actions, with counts and citations.
- These exports cover the whole selected range. Markdown exports no longer contain HTML entities.
- Record decisions when you ask for a retrospective or decision map, from the session you ask in, with the new `record_decisions` tool. Historian checks every quote against its source and sends no model request of its own.
- Remove background synthesis: its queue, classifier, daily allowance, `automaticRequestsPerDay` setting, `manage authorize-synthesis`, and pending count. Decisions already recorded are kept.
- Cite an event from the full record as evidence for a decision, a note, or a saved process review.
- A retrospective or decision map holds every decision, note, and image in the selected range with the activity they cite, instead of the latest 20 records. It says how much uncited activity it left out. Pass `limit` for the latest records of every kind.
- An export reads the archive without holding its write lock, so a long export never delays a recording session.
- This release moves each archive to schema 3 the first time it opens one. An earlier Historian cannot open a moved archive, so update every installation that shares an archive together.
- `manage status` and `get_status` report, for each session, whether its transcript is fully copied and indexed, and list sessions that hooks captured with no transcript. `manage sessions` lists every session.
- Status names other archives recorded for the same project path, and `manage history all` reads history across them without changing them.
- Name the repository each event ran in, including work in other repositories and linked worktrees.
- Index a forked or resumed session's inherited history once, under the session it came from.

## 0.1.10

- Install as `historian@stevekinney` in Claude Code and Codex. Moving an existing installation keeps its external archive and requires moving activation to the new plugin ID.

## 0.1.9

- Add the shared Lost Gradient icon and publisher metadata to both host packages.

## 0.1.8

- Count each Codex child request once in `get_usage`, including the first request when the child inherits a copy of its parent's history.

## 0.1.7

- Read a session family's recorded model usage through the `get_usage` MCP tool, including a fresh stdio connection after the session ends.
- Use `serve owner` for standalone review, recording, and exports. Generate standalone capture hooks with `manage hooks`.
- Store new offline exports alongside the archive. Existing snapshots can still be reopened from their original worktree.
- Open the Settings tab to manage capture policy shared by both hosts. Automatic synthesis starts off for new archives.

## 0.1.6

- Preserve valid Claude Code capture events when another event in the batch is malformed. Retry an unacknowledged write once with the same event IDs.
- Give prompts, responses, and Git, build, and test evidence priority when the capture queue fills. Archive status shows recent identifiable losses by session, event ID, and reason.
- Upgrade both hosts before reopening a shared archive. The first 0.1.6 open adds capture loss tracking to the existing database.

## 0.1.5

- Preserve the original project archive when Git is initialized in a directory Historian already records. Linked worktrees share the same history, and independent clones keep separate archives.

## 0.1.4

- Capture selected Git, build, and verification calls after a simple project-local `cd`, including package scripts named `check`, `check:…`, and `test:…`. When a shell result cannot establish the individual command's outcome, the timeline reports it as unknown. Historian stores the command category and outcome without collecting the command text.

## 0.1.3

- The portable `install-historian` script installs or upgrades either host. Upgrades preserve project activation and the existing shared archive.

## 0.1.2

- The Codex desktop plugin bundles a local timeline. Open a project decision, follow its linked evidence from either host, and return to the same decision in the timeline.

## 0.1.1

Historian keeps a local record of how a project took shape. Use the history to revisit decisions and their evidence, then turn recurring friction into a process experiment with a measurable outcome.

- Claude Code can record notes and screenshots through MCP and browse narrative, decisions, timeline, and process reviews in `/historian:open`.
- Codex records selected lifecycle activity, notes, and screenshots in the same archive. The local CLI can search, read, and export histories captured by either host.
- Git linked worktrees share a history. Independent clones get separate archives.
- Node.js 24 or later is the default runtime. The checksum-verifying release installer accepts `--native` for platform-specific packages.
- Lost Gradient is the publisher. Historian is distributed under the MIT license.

The Node package format was tested on macOS arm64 and Linux arm64 with Claude Code 2.1.331 and Codex 0.171.0. See the [installation guide](./README.md) for host setup and the [privacy notes](./PRIVACY.md) for capture, model calls, and archives.
