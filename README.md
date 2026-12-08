# Historian

<img src="https://raw.githubusercontent.com/stevekinney/historian/main/plugin/assets/icon.png" width="96" height="96" alt="Historian icon">

Historian records evidence about how a project took shape. Its Claude Code Mod, local MCP server, and recording skill save selected lifecycle evidence, notes, and PNG or JPEG screenshots with the project, worktree, session, turn, and tool call that produced them. Linked Git worktrees share one history. Each independent clone has its own, even when it has the same name, remote, and commit.

Lost Gradient releases Historian under the MIT license. See the [release notes](./CHANGELOG.md) and [privacy notes](./PRIVACY.md).

## Install

### Steve Kinney marketplace

Both hosts install `historian@stevekinney` from the [Steve Kinney marketplace](https://github.com/stevekinney/agent-plugins). If you have an existing `historian@lostgradient` install, follow the [migration guide](https://github.com/stevekinney/agent-plugins#move-an-existing-installation).

```sh
claude plugin marketplace add 'stevekinney/agent-plugins#main'
claude plugin install historian@stevekinney --scope project
codex plugin marketplace add stevekinney/agent-plugins --ref main
codex plugin add historian@stevekinney
```

For local rehearsal, pass the absolute path to the staged `release/marketplace/` directory as the marketplace source. Both plugin manifests carry the release version so installed copies can update when a new version is published.

### Local development

The portable release packages require Node.js 24 or later. Bun is needed to build from source. Run `bun install --frozen-lockfile` and `bun run build` on the platform you are packaging. The build stages the Claude package in `plugin/` and the Codex package in `codex-plugin/`. Register the local marketplace with `claude plugin marketplace add <absolute-path-to-historian>`. From a project, run `claude plugin install historian@stevekinney --scope project`. For all projects, use `--scope user`. Start a new Claude CLI session and use `/historian:record-history` or ask Claude to call `record_note` or `save_image`. Supply a project-relative PNG or JPEG path for a screenshot. MCP clients can also send base64 image bytes with a matching MIME type. Use `search_history` to find records and `get_history` to read their evidence, corrections, and attachments. To update a decision, add a correction with `record_note` and set `amends` to its record ID.

Archive files live under `~/.local/share/historian/projects/<archive-id>/`. Set `HISTORIAN_DATA_DIRECTORY` to an absolute path to change the data location. Git projects use a marker inside Git's common directory. A read-only Git directory with an existing marker can reopen its archive. An unmarked read-only Git directory returns an identity error. Directory projects use their canonical path. Moving a clone to a new location opens a separate archive. The earlier archive remains on disk. Prototype receipts remain in the original `host-contract` directory.

If Historian is already recording a directory when you initialize Git there, it continues using the same archive and records Git provenance on new entries. Linked worktrees share that archive. If Git metadata lives outside the project directory, open Historian from the primary checkout before recording in a linked worktree. Independent clones, including replacements at the same path, keep separate histories. Previously split archives still open independently. When backing up Historian's data directory, keep its `lineage/` metadata alongside `projects/`.

## Prepare release packages

Run `bun install --frozen-lockfile` and `bun run build:release` to build two portable marketplace ZIPs under `release/node/`. Each host gets a ZIP with the same JavaScript bundle, a launcher, and dependency license notices. The default install uses Node.js 24 or later on `PATH`.

Starting with Historian `0.1.3`, use the same `install-historian` script for a fresh portable install or an upgrade. Download it with `SHA256SUMS` and the ZIP for your host from the corresponding [GitHub release](https://github.com/stevekinney/historian/releases) into one directory, then run it from your project.

```sh
sh /path/to/release/install-historian claude 0.1.10
sh /path/to/release/install-historian codex 0.1.10
```

The installer checks the selected ZIP's SHA-256 before extracting it and registering the local marketplace. Installed marketplace files live under `~/.local/share/historian/marketplaces/` by default. Set `HISTORIAN_INSTALL_DIRECTORY` to choose another location. Review and trust the installed Codex hooks before starting a new session.

For an existing ZIP install with the `@lostgradient` identifier, close both hosts, save the old activation scopes, and follow the [migration guide](https://github.com/stevekinney/agent-plugins#move-an-existing-installation). Use the new ZIP installer in place of registering the Git marketplace and installing its package. Keep the existing archive directory. Apply the original activation settings to the new ID and remove the old installed plugin before starting capture again. The first `0.1.6` or later open upgrades an older SQLite archive to schema 2. Codex asks you to review and trust hooks when their installed identity changes.

Run `bun run verify:clean-install` to rehearse both Node installs with Bun off the hosts' `PATH` and loopback model fixtures. The verifier checks that a Claude MCP note, a Codex MCP note and screenshot, and a Codex hook event share one SQLite archive under distinct host sessions. It also checks that the Codex tools reject missing or conflicting host metadata and that the installed timeline can read a decision and its linked Claude evidence. Set `HISTORIAN_TEST_NODE` to an absolute Node executable path to test a specific release. The release rehearsal builds the ZIPs once and verifies those same files on macOS and Linux, arm64 and x64, using Node 24.22.1.

### Native fallback

Run `bun run build:native-release` on macOS to build platform-specific ZIPs for macOS arm64 and x64 and glibc Linux arm64 and x64. The ZIPs and their checksum list live directly under `release/`. The macOS executables are ad-hoc signed for local rehearsal. Pass `--native` to select the executable for your operating system and CPU.

```sh
sh /path/to/release/install-historian --native claude 0.1.10
sh /path/to/release/install-historian --native codex 0.1.10
```

Run `bun run verify:clean-native-install` locally to verify checksum rejection, binary architecture, and the installed hook or MCP entry point. The credentialed `verify:release` includes this check and the live Claude gates.

The native ZIPs retain the bundled Bun runtime notices. To rebuild using a compatible Bun binary relinked with a modified runtime, set `HISTORIAN_BUN_RUNTIME_DIRECTORY` to a directory containing `<target>/bun` for each platform and run the native build.

The native fallback is available as a local build. The public Lost Gradient marketplace and GitHub release distribute the portable Node packages.

## Run Historian from source with Node

With the workspace dependencies installed, run the Historian host with Node 26.6.0 from your project directory. The Node host uses `node:sqlite` for the existing project archive. The packaged plugins still provide native launchers.

```sh
node /absolute/path/to/historian/source/host.ts manage status
node /absolute/path/to/historian/source/host.ts manage hooks claude
node /absolute/path/to/historian/source/host.ts manage hooks codex
```

The last two commands generate host-specific hook settings that invoke the Node writer. For Claude's classic hooks, run Claude Code with `HISTORIAN_CAPTURE_MODE=classic`. For Codex, review and trust the generated hooks in the host. Register one capture configuration per host. The read-only `source/node-companion.ts` remains available for aggregate counts and recent tool outcomes from an explicitly selected archive.

To verify Node capture with both installed host CLIs and an archive that contains at least one recorded tool call, run:

```sh
node tests/verify-node-companion.ts /absolute/path/to/history.sqlite
```

The verifier makes a disposable SQLite backup and uses it as the archive for both hosts. It runs a local turn in each host, checks that their hooks recorded separate sessions in that one archive, and runs SQLite's integrity check. Both model fixtures listen on loopback, and Bun is off the hosts' `PATH`.

## Browse project history

Run `/historian:open` in an interactive Claude Code session to open the current project's archive. **Narrative** groups claims into episodes and other activity by session. **Decisions** shows synthesized claims and deliberate proposals, decisions, experiments, outcomes, and amendments. **Timeline** shows the selected records in chronological order with worktree and session context.

Choose **Filters** to narrow all three views by text, topic, worktree path, session ID, or an inclusive UTC date range. Use `YYYY-MM-DD` for dates and leave a field blank to clear it. The header identifies the archive and reports capture state, the count of records, and known gaps. Use **Refresh** to pick up new records.

Choose **Evidence** to see the source, author, time, and supporting records. You can follow citations and revisions in the pane. **Back** returns to the row you opened on the same page with the same filters. In the terminal, use `1` through `4` to switch views, `5` through `9` to inspect visible-page history records, and `b` to go back. If the pane is shorter than the content, use Page Up and Page Down while it has focus.

### Codex desktop timeline

With Historian 0.1.2 or later installed, start a fresh chat in a trusted project, trust Historian's turn-binding hook, and ask Codex to open the Historian timeline. The panel shows recent entries from the project's shared archive. Select a decision, choose **Open linked evidence** to see the source and its host session, then choose **Back to previous evidence** to return to the selected row. If you reopen a chat after its local connection ends, ask Codex to open the timeline again.

## Track process experiments

Ask `/historian:process-retrospective` to save a review. Open **Process Review** in `/historian:open` to read its findings, follow the cited evidence within the review's original scope, and see coverage gaps. This tab lists the current project's saved reviews independently of the history filters.

Choose **Use suggestion** to start from a proposed experiment or **Add experiment** to write your own. Set the change to try and how you'll measure success, then choose **Save experiment**. Later, use **Record outcome** on the experiment to add an observation. Historian keeps the success measure and every dated outcome together with the finding that motivated the experiment.

The next `/historian:process-retrospective` compares recorded outcomes with each experiment's original measure and recommends what to keep, change, or drop. It marks a result as unmeasured when there is no outcome in the requested window, and inconclusive when the available evidence cannot settle the measure. Saved follow-ups show their assessments and cited outcomes in **Process Review**.

## Export a history

Record a choice with `/historian:record-history` and include its rationale or evidence when you have it. To attach a screenshot, have the browser save a PNG or JPEG inside the project and give its relative path to that skill.

An interactive prompt such as “Please record this decision in Historian: Use SQLite for offline storage.” can appear as separate user-request evidence on the resulting note. Historian adds that link when Claude Code supplies a user transcript row that matches the note’s turn. The note keeps the author of the tool call, and the evidence shows who requested it.

Ask `/historian:retrospective` for a narrative or `/historian:decision-map` for a graph. You can select a topic, date range, worktree, or session. The skill first reads the selected range and records the decisions it finds, then previews the selection and asks before writing the bundle. The export holds every decision, note, and image in the range with the activity they cite, and says how much uncited activity it left to the timeline and build guide. Ask for the latest records instead to get recent activity of every kind. Images are excluded unless you request them.

Ask `/historian:timeline` for a chart of the project's development with its commits, pull requests, merges, notes, and failures marked. Ask `/historian:build-guide` for a step-by-step account of how it was built: one step for each request you typed, with the questions, changes, commands, and commits that followed. Ask `/historian:obstacle-review` for what slowed the work down: failures grouped by cause, commands that failed repeatedly, files reworked, interruptions, and denied actions. All three read the full record of events, cover the whole range you select, and cite event IDs that `get_event` opens. Each states what its counts mean. They make no model request: the skill writes any narrative from the export, in the session where you asked.

Ask `/historian:process-retrospective` what to improve about intake, plan review, design, or code review. For example, ask which findings from the last month could have been caught earlier. The review cites observed cases, labels hypotheses and missing evidence, and proposes changes with success measures. Ask for an evidence bundle when you want to share the supporting history.

Open `index.html` from the returned folder for a local timeline, graph, and evidence view. The same folder contains Markdown, structured data, and a checksum manifest. Save its manifest ID to reopen and verify that frozen selection later.

## Manage an archive

From the checkout or worktree, run `<path-to-historian-executable> manage status` to see the archive ID, current worktree, last write, observation count, and the count of recorded decisions. Replace `status` with `history` to print the recorded history, or with `pause` and `resume` to control writes. `purge <archive-id>` clears the matching archive and leaves it paused. Both pause and purge invalidate outstanding write tokens. A linked worktree sees these changes immediately because it uses the same archive. Status includes recorded capture gaps.

Status also reconciles the record session by session. `coverage` counts sessions that are complete (every transcript file copied and read into the event index), still copying, awaiting the index, or captured by hooks with no transcript in the archive, and lists up to 20 that are not complete. Run `manage sessions` for every session with its files, transcript bytes, indexed bytes and lines, event count, and hook captures. Stored tool results and workflow files are copied and never indexed, so only transcript files have to reach the index. A file of any kind whose copy is unfinished shows the session as copying. A line the host is still writing shows as awaiting the index until it ends.

A project path can have more than one archive, for example after its Git identity changed. `otherArchives` in status names each other archive that recorded one of this archive's project paths, with its schema version, record count, first and last write, and `missingHere`, the number of its records this archive does not hold. Run `manage history all` to read this archive's history together with the records only those archives hold, oldest first, each labelled with its archive ID. Historian opens the other archives for reading only and never migrates or changes them. It matches on recorded paths, so an archive that holds only transcripts is not found, and one it cannot open is listed as `unreadable`.

For Claude Code Mods, status also lists up to 30 recent losses with the session, event kind, source ID, and reason. Reasons cover rejected event data, unacknowledged writes, buffer overflow, and the final batch limit at shutdown. An unacknowledged batch gets one retry while the Mod is running. When space runs out, Historian keeps prompts, responses, and Git, build, and test evidence ahead of routine activity. Earlier archives recorded only a total. If the final write fails or the host exits before reporting a loss, that loss can still be missing from status.

### Preserved transcripts

Historian keeps a complete copy of each recorded session's host transcript under `transcripts/` in the project archive, including subagent transcripts, stored tool results, and workflow files. It stores new bytes when a session starts, about once a minute while turns complete, and when the session ends. A session that ends before its last bytes are stored catches up when the next session starts in that project. The Codex and classic Claude Code hooks preserve the file their hook input names. `manage status` reports the preserved sessions, files, and bytes, and how many files are still incomplete.

To import sessions that ran before Historian was installed, name the host's transcript folder for the project. Claude Code keeps one folder for each project.

```sh
<path-to-historian-executable> manage backfill <transcript-directory>
```

Codex keeps every project's sessions together, nested by date, and moves finished ones to a second folder. Name both folders and add `codex`. Historian reads the first line of each session file for the directory it ran in and keeps only sessions that ran in this project: a path the archive has recorded, a worktree the repository lists now, or a directory inside one of those. It reports how many sessions it left alone as `otherProjects`. It reads compressed session files, keeps an agent's file with the session that spawned it, and keeps an agent whose session is in neither folder as a session of its own.

```sh
<path-to-historian-executable> manage backfill ~/.codex/sessions ~/.codex/archived_sessions codex
```

A backfilled session takes the ID its hooks recorded it under, so `manage sessions` shows its transcript and its captures as one session. A Codex session that ran in a worktree which no longer exists and was never recorded is not imported.

Historian reads the preserved transcripts into an event index: one event for each prompt, reply, command, edit, commit, pull request, question and answer, subagent, and failure, with the directory and branch where it happened. The index updates whenever new bytes are stored. `manage index rebuild` discards it and reads every preserved transcript again, and `manage status` reports the indexed events and failures.

`search_events` searches the index by words and by what an event is: its kind, actor, tool, outcome, repository, directory, branch, agent, session, and time. It returns up to 500 matches a call and a `next` value that continues from the last one, so a long history can be read to its end. `get_event` returns one event in full, with its output, the events it produced, and the transcript line it came from. Both redact credentials and excluded paths in what they return. The stored copy stays verbatim.

An event's repository is the Git repository its directory belonged to when the event was first indexed. Linked worktrees resolve to the repository they belong to. A directory that no longer exists when an older session is imported has no repository, unless it sat inside one. A forked or resumed session's file starts with a copy of its parent's lines. Those events are indexed once, under the parent.

The preserved copy is verbatim. See the [privacy notes](./PRIVACY.md) before backing up or sharing an archive directory. Pause stops preservation, and purge removes the preserved files.

Open the Settings tab in `/historian:open` to pause or resume the archive, edit excluded paths, or set the excerpt limit. Changes apply to Claude and Codex capture and to all linked worktrees using that archive. Read the same policy from either host with `manage status`.

Use `manage configure '{"excerptBytes":1024,"excludedPaths":["private"]}'` to change the policy from the command line. Exclusions apply to recorded tool paths and literal path mentions in new excerpts. Set the excerpt limit to zero to capture metadata without automatic text excerpts.

Historian sends no model request. Decisions are recorded when you ask for a retrospective or decision map: the session you ask in reads the selected range and submits what it finds, and Historian accepts a decision only when every quote matches its source word for word. Use `manage decisions` to inspect accepted claims with the exact source IDs and time range behind each one. Earlier releases recorded decisions in the background against a daily allowance. That queue, the `automaticRequestsPerDay` setting, and `manage authorize-synthesis` are removed, and decisions already recorded are kept.

For an owner-authored amendment, run the companion with `manage correct <record-id>` and supply a JSON object on standard input with `text` and, optionally, `rationale` or `evidenceIds`. Historian keeps the original and every amendment. The latest owner amendment supplies the active wording when one exists, including after a later model amendment.

## Use Historian without Mods

Launch the built or installed `dist/historian` with arguments `serve owner` using a local stdio MCP client. Start it with the intended project or linked worktree as its working directory, and use the same `HISTORIAN_DATA_DIRECTORY` as capture. The owner server grants archive write access to its local client. Connect it to a client you trust. An assessment runner can launch a fresh server after a session exits.

| Task | Tool |
| --- | --- |
| Check capture coverage | `get_status` returns policy, recorded decisions, and recent capture sessions. |
| Read the full record | `search_events` finds prompts, replies, commands, edits, commits, questions, subagents, and failures. `get_event` opens one. |
| Read evidence | `search_history` accepts project scope filters. Pass the same filters to `get_history` when opening a citation. |
| Record decisions | `record_decisions` accepts the decisions a session found, each citing an event or record with an exact quote. An invalid citation rejects the call. |
| Record evidence | `record_note` and `save_image` preserve manual owner provenance. Images can use a project-relative path or base64 bytes. |
| Export a timeline, guide, or obstacle review | `generate_artifact` with `kind: timeline`, `guide`, or `obstacles` reads the event index over `from`, `to`, `session`, `repository`, and `branch`. |
| Generate or open an export | `generate_artifact` writes under the archive's `exports/` directory. Pass `open: true` to request the local browser opener. Pass `snapshot` with its manifest ID to replay a frozen bundle. |
| Review past work | `list_process_experiments` returns measures and outcome IDs. Use `record_process_review` to save findings and `manage_process_review` to list, read, save an experiment, or record an outcome. |
| Read usage after a session | `get_usage` accepts `session` and a half-open epoch-millisecond window `from` and `to`. Use the native Claude session ID or a Codex ID prefixed with `codex:`. |

Usage counts uncached input, cache reads, cache writes, and output separately. Claude Mod rows use turn totals at completion. Codex rows use verified request deltas observed in a bounded session-file tail on `Stop` or `SubagentStop`. Child sessions with recorded ancestry join the family. Coverage codes identify missing telemetry and unpriced records. Direct API estimates cite published rates and can cover only part of a report. The report excludes account quota, external model charges, and background synthesis.

For assisted retrospectives, connect the owner server and link `fallback/historian-local-review` into the project's `.agents/skills/` for Codex or `.claude/skills/` for Claude Code. Ask for a review of intake, planning, design, or code review.

### Enable lifecycle capture

Generate the hook configuration with `"$HISTORIAN_HOST" manage hooks claude` or `"$HISTORIAN_HOST" manage hooks codex`. These standalone settings point to the executable that generated them. Regenerate them if you move the executable. Packaged hooks resolve the executable relative to the installed plugin.

- For classic Claude Code, merge the generated entries into the `hooks` property of `.claude/settings.local.json` or `~/.claude/settings.json`. Start Claude with `HISTORIAN_CAPTURE_MODE=classic claude`. That setting selects the classic recorder for the entire process and disables Mod capture, session-bound Mod tool bindings, and background synthesis in that process. Unset the variable or set it to `mod` before launching to use the Mod again. See the [Claude Code hook reference](https://code.claude.com/docs/en/hooks).
- For Codex, install the built `codex-plugin/` package through a marketplace or merge the standalone entries into `.codex/hooks.json` in a trusted project or `~/.codex/hooks.json` for user-wide capture. Review and trust the generated definitions using `/hooks` in the CLI or **Settings** → **Hooks** in the desktop app. Register these definitions at one scope for each host to avoid repeated deliveries. See the [Codex hook reference](https://learn.chatgpt.com/docs/hooks).

The installed Codex plugin also exposes `record_note` and `save_image`. Trust the plugin’s `UserPromptSubmit` MCP hook and start a fresh turn before asking Codex to record something. For a screenshot, give it a project-relative PNG or JPEG path. The tools use the project, session, and turn supplied by Codex and return `historian_context_unavailable` when that context cannot be verified.

Both recorders capture bounded, redacted prompt and assistant excerpts, session boundaries, and selected edit, Git, build, and test events. The recorder uses the hook fields that the installed host supplies. It recognizes selected shell commands after a simple project-local `cd`, including `check` and `check:…` package scripts. When a compound shell call obscures the individual command outcome, Historian records it as unknown. For Bash, Historian reads a bounded portion of the local Codex session file and matches the completed execution event by thread, turn, and tool call ID. It keeps only the exit code and outcome from that event. If there is no verifiable match, such as in an ephemeral session without structured outcome metadata, the result stays unknown. The owner MCP tool `get_status` reports the recorder and observed event kinds for the latest 20 captured sessions. Classic and Codex use separate session IDs within the same archive. Set `HISTORIAN_CAPTURE_MODE=manual` before launch to disable automatic capture while keeping the local commands available. Fallback capture does not submit background model requests. Its assisted reviews run on demand against local evidence.

## Verification

Run `bun test tests/fallback.test.ts` for recorder selection, clone isolation, manual evidence, offline export, and the local experiment workflow.

Run `bun test tests/exports.test.ts` for deterministic export and scope checks, `bun run verify:offline-reader` for Chromium with networking disabled, and `bun run verify:skills` to verify that Claude Code discovers the artifact skills.

Run `bun run test` for archive tests and `bun run verify:concurrency` for the multiprocess check. `bun run verify:capture-overhead` runs the warmed baseline and enabled Mod against the same mocked Claude event workload. Run `with-anthropic-credentials bun run verify:host-contract` when credentials are supplied through the local wrapper. The live rehearsal uses a disposable Claude configuration, two same-name clones, and a linked worktree. It requires Node.js, `expect`, and Chromium, and sends synthetic prompts to the configured Anthropic account. Set `HISTORIAN_CHROMIUM` to a different Chromium executable if needed.
