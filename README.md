# Historian

Historian records evidence about how a project took shape. Its Claude Code Mod, local MCP server, and recording skill save selected lifecycle evidence, notes, and PNG or JPEG screenshots with the project, worktree, session, turn, and tool call that produced them. Linked Git worktrees share one history. Each independent clone has its own, even when it has the same name, remote, and commit.

Lost Gradient releases Historian under the MIT license. See the [release notes](./CHANGELOG.md) and [privacy notes](./PRIVACY.md).

## Local installation

The portable release packages require Node.js 24 or later. Bun is needed to build from source. Run `bun install --frozen-lockfile` and `bun run build` on the platform you are packaging. The build stages the Claude package in `plugin/` and the Codex package in `codex-plugin/`. Register the local marketplace with `claude plugin marketplace add <absolute-path-to-historian>`. From a project, run `claude plugin install historian@lostgradient --scope project`. For all projects, use `--scope user`. Start a new Claude CLI session and use `/historian:record-history` or ask Claude to call `record_note` or `save_image`. Supply a project-relative PNG or JPEG path for a screenshot. MCP clients can also send base64 image bytes with a matching MIME type. Use `search_history` to find records and `get_history` to read their evidence, corrections, and attachments. To update a decision, add a correction with `record_note` and set `amends` to its record ID.

Archive files live under `~/.local/share/historian/projects/<archive-id>/`. Set `HISTORIAN_DATA_DIRECTORY` to an absolute path to change the data location. Git projects use a marker inside Git's common directory. A read-only Git directory with an existing marker can reopen its archive. An unmarked read-only Git directory returns an identity error. Directory projects use their canonical path. Moving a clone to a new location opens a separate archive. The earlier archive remains on disk. Prototype receipts remain in the original `host-contract` directory.

If Historian is already recording a directory when you initialize Git there, it continues using the same archive and records Git provenance on new entries. Linked worktrees share that archive. If Git metadata lives outside the project directory, open Historian from the primary checkout before recording in a linked worktree. Independent clones, including replacements at the same path, keep separate histories. Previously split archives still open independently. When backing up Historian's data directory, keep its `lineage/` metadata alongside `projects/`.

## Prepare release packages

Run `bun install --frozen-lockfile` and `bun run build:release` to build two portable marketplace ZIPs under `release/node/`. Each host gets a ZIP with the same JavaScript bundle, a launcher, and dependency license notices. The default install uses Node.js 24 or later on `PATH`.

Starting with Historian `0.1.3`, use the same `install-historian` script for a fresh portable install or an upgrade. Download it with `SHA256SUMS` and the ZIP for your host from the corresponding [GitHub release](https://github.com/stevekinney/historian/releases) into one directory, then run it from your project.

```sh
sh /path/to/release/install-historian claude 0.1.6
sh /path/to/release/install-historian codex 0.1.6
```

The installer checks the selected ZIP's SHA-256 before extracting it and registering the local marketplace. Installed marketplace files live under `~/.local/share/historian/marketplaces/` by default. Set `HISTORIAN_INSTALL_DIRECTORY` to choose another location. Review and trust the installed Codex hooks before starting a new session.

The script upgrades existing portable installs from `0.1.1` through `0.1.5` using the same commands. Close sessions using the shared archive, upgrade both plugins, then start new sessions. The first `0.1.6` open upgrades the existing SQLite archive to schema 2. Older plugin versions cannot open that schema. Codex may ask you to review and trust its hooks again.

Run `bun run verify:clean-install` to rehearse both Node installs with Bun off the hosts' `PATH` and loopback model fixtures. The verifier checks that a Claude MCP note, a Codex MCP note and screenshot, and a Codex hook event share one SQLite archive under distinct host sessions. It also checks that the Codex tools reject missing or conflicting host metadata and that the installed timeline can read a decision and its linked Claude evidence. Set `HISTORIAN_TEST_NODE` to an absolute Node executable path to test a specific release. The release rehearsal builds the ZIPs once and verifies those same files on macOS and Linux, arm64 and x64, using Node 24.22.1.

### Install from the Lost Gradient marketplace

Both hosts install `historian@lostgradient` from the same GitHub marketplace branch.

```sh
claude plugin marketplace add 'stevekinney/historian#marketplace'
claude plugin install historian@lostgradient --scope project
codex plugin marketplace add stevekinney/historian --ref marketplace
codex plugin add historian@lostgradient
```

For local rehearsal, pass the absolute path to the staged `release/marketplace/` directory as the marketplace source. Both plugin manifests carry the release version so installed copies can update when a new version is published.

### Native fallback

Run `bun run build:native-release` on macOS to build platform-specific ZIPs for macOS arm64 and x64 and glibc Linux arm64 and x64. The ZIPs and their checksum list live directly under `release/`. The macOS executables are ad-hoc signed for local rehearsal. Pass `--native` to select the executable for your operating system and CPU.

```sh
sh /path/to/release/install-historian --native claude 0.1.6
sh /path/to/release/install-historian --native codex 0.1.6
```

Run `bun run verify:clean-native-install` locally to verify checksum rejection, binary architecture, and the installed hook or MCP entry point. The credentialed `verify:release` includes this check and the live Claude gates.

The native ZIPs retain the bundled Bun runtime notices. To rebuild using a compatible Bun binary relinked with a modified runtime, set `HISTORIAN_BUN_RUNTIME_DIRECTORY` to a directory containing `<target>/bun` for each platform and run the native build.

The native fallback is available as a local build. The public Lost Gradient marketplace and GitHub release distribute the portable Node packages.

## Run Historian from source with Node

With the workspace dependencies installed, run the Historian host with Node 26.6.0 from your project directory. The Node host uses `node:sqlite` for the existing project archive. The packaged plugins still provide native launchers.

```sh
node /absolute/path/to/historian/source/host.ts local status
node /absolute/path/to/historian/source/host.ts local hooks claude
node /absolute/path/to/historian/source/host.ts local hooks codex
```

The last two commands generate host-specific hook settings that invoke the Node writer. For Claude's classic hooks, run Claude Code with `HISTORIAN_CAPTURE_MODE=classic`. For Codex, review and trust the generated hooks in the host. Register one capture configuration per host. The read-only `source/node-companion.ts` remains available for aggregate counts and recent tool outcomes from an explicitly selected archive.

To verify Node capture with both installed host CLIs and an archive that contains at least one recorded tool call, run:

```sh
node tests/verify-node-companion.ts /absolute/path/to/history.sqlite
```

The verifier makes a disposable SQLite backup and uses it as the archive for both hosts. It runs a local turn in each host, checks that their hooks recorded separate sessions in that one archive, and runs SQLite's integrity check. Both model fixtures listen on loopback, and Bun is off the hosts' `PATH`.

## Browse project history

Run `/historian:open` in an interactive Claude Code session to open the current project's archive. **Narrative** groups claims into episodes and other activity by session. **Decisions** shows synthesized claims and deliberate proposals, decisions, experiments, outcomes, and amendments. **Timeline** shows the selected records in chronological order with worktree and session context.

Choose **Filters** to narrow all three views by text, topic, worktree path, session ID, or an inclusive UTC date range. Use `YYYY-MM-DD` for dates and leave a field blank to clear it. The header identifies the archive and reports capture state, known gaps, and pending synthesis jobs. Use **Refresh** to pick up new records.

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

Ask `/historian:retrospective` for a narrative or `/historian:decision-map` for a graph. You can select a topic, date range, worktree, or session. The skill previews the selection and asks before writing the bundle. Images are excluded unless you request them.

Ask `/historian:process-retrospective` what to improve about intake, plan review, design, or code review. For example, ask which findings from the last month could have been caught earlier. The review cites observed cases, labels hypotheses and missing evidence, and proposes changes with success measures. Ask for an evidence bundle when you want to share the supporting history.

Open `index.html` from the returned folder for a local timeline, graph, and evidence view. The same folder contains Markdown, structured data, and a checksum manifest. Save its manifest ID to reopen and verify that frozen selection later.

## Manage an archive

From the checkout or worktree, run `<path-to-historian-executable> manage status` to see the archive ID, current worktree, last write, observation count, and pending synthesis count. Replace `status` with `history` to print the recorded history, or with `pause` and `resume` to control writes. `purge <archive-id>` clears the matching archive and leaves it paused. Both pause and purge invalidate outstanding write tokens. A linked worktree sees these changes immediately because it uses the same archive. Status includes recorded capture gaps and pending synthesis work.

For Claude Code Mods, status also lists up to 30 recent losses with the session, event kind, source ID, and reason. Reasons cover rejected event data, unacknowledged writes, buffer overflow, and the final batch limit at shutdown. An unacknowledged batch gets one retry while the Mod is running. When space runs out, Historian keeps prompts, responses, and Git, build, and test evidence ahead of routine activity. Earlier archives recorded only a total. If the final write fails or the host exits before reporting a loss, that loss can still be missing from status.

Open the Settings tab in `/historian:open` to pause or resume the archive, edit excluded paths, set the excerpt limit, or change the daily automatic synthesis allowance. Changes apply to Claude and Codex capture and to all linked worktrees using that archive. Read the same policy from either host with `local status`.

Use `manage configure '{"excerptBytes":1024,"excludedPaths":["private"],"automaticRequestsPerDay":0}'` to change the policy from the command line. Exclusions apply to recorded tool paths and literal path mentions in new excerpts. Set the excerpt limit to zero to capture metadata without automatic text excerpts. New archives start with automatic synthesis off. A positive daily allowance lets the Claude Code Mod send selected redacted evidence, including eligible queued evidence, to Claude. Existing archives keep their previous allowance. Use `manage decisions` to inspect accepted claims and their citations.

Use `manage authorize-synthesis <requests>` to set today’s extra model-request allowance for jobs already queued. The worker spends the automatic allowance first and reserves classification and completion separately. Run the command with `0` to revoke the unused extra allowance. Pause suspends processing, and the grant expires at local midnight. `manage status` reports both allowances and uncertain attempts, while `manage decisions` shows the exact source IDs and time range used for each result.

For an owner-authored amendment, run the companion with `manage correct <record-id>` and supply a JSON object on standard input with `text` and, optionally, `rationale` or `evidenceIds`. Historian keeps the original and every amendment. The latest owner amendment supplies the active wording when one exists, including after a later model amendment.

## Use Historian without Mods

After building Historian, set `HISTORIAN_HOST` to the path to the built or installed `dist/historian` executable. Run the local commands from the project or linked worktree you want to inspect. They work with either assistant and from an ordinary shell. They resolve the archive using the same checkout identity and `HISTORIAN_DATA_DIRECTORY` as the Mod.

```sh
"$HISTORIAN_HOST" local status
"$HISTORIAN_HOST" local search '{"query":"offline","limit":10}'
"$HISTORIAN_HOST" local evidence '{"id":"RECORD_ID","evidenceDepth":4}'
printf '%s\n' '{"text":"Keep the index local.","kind":"decision"}' | "$HISTORIAN_HOST" local note
"$HISTORIAN_HOST" local image '{"path":"proof.png","sourceKind":"screenshot","caption":"Offline startup"}'
"$HISTORIAN_HOST" local open '{"kind":"retrospective","limit":50}'
"$HISTORIAN_HOST" local export '{"kind":"decision-map","includeImages":true}'
```

`local open` writes a frozen, offline HTML reader and opens it in your browser when an opener is available. The reader shows the narrative, decision graph, timeline, and evidence. Both commands return the bundle's location and manifest ID. Use `local open '{"snapshot":"MANIFEST_ID"}'` from the worktree that published the bundle to verify and reopen it. Images are included only on request. Owner-written notes and images from the local commands carry manual provenance. Set an image's `anchor` to a record ID or attach `evidenceIds` to a note to connect it to a host session's evidence.

Use `local process '{"action":"list"}'` to find saved reviews. Use `{"action":"read","reviewId":"REVIEW_ID"}` to read one. To save an experiment, pass `{"action":"experiment","reviewId":"REVIEW_ID","id":"EXPERIMENT_ID","finding":0,"change":"Try offline startup","successMeasure":"One successful offline start"}` with a unique lowercase ID of at least eight characters and a zero-based finding index. To record an outcome, pass `{"action":"outcome","reviewId":"REVIEW_ID","experimentId":"EXPERIMENT_ID","id":"OUTCOME_ID","text":"One offline start passed."}`. Use `local experiments` to retrieve the original measures and dated outcomes. Existing reviews and experiments are shared with the Mod's Process Review tab.

For assisted retrospectives, link the directory `fallback/historian-local-review` into the project's `.agents/skills/` for Codex or `.claude/skills/` for Claude Code. Set `HISTORIAN_HOST` in the assistant's launch environment or give it the absolute host path. Ask it to use the `historian-local-review` skill for a review of intake, planning, design, or code review. The skill reads the archive, compares experiments with their success measures, and can save a review on request.

### Enable lifecycle capture

Generate the hook configuration with `"$HISTORIAN_HOST" local hooks claude` or `"$HISTORIAN_HOST" local hooks codex`. These standalone settings point to the executable that generated them. Regenerate them if you move the executable. Packaged hooks resolve the executable relative to the installed plugin.

- For classic Claude Code, merge the generated entries into the `hooks` property of `.claude/settings.local.json` or `~/.claude/settings.json`. Start Claude with `HISTORIAN_CAPTURE_MODE=classic claude`. That setting selects the classic recorder for the entire process and disables Mod capture, session-bound Mod tool bindings, and background synthesis in that process. Unset the variable or set it to `mod` before launching to use the Mod again. See the [Claude Code hook reference](https://code.claude.com/docs/en/hooks).
- For Codex, install the built `codex-plugin/` package through a marketplace or merge the standalone entries into `.codex/hooks.json` in a trusted project or `~/.codex/hooks.json` for user-wide capture. Review and trust the generated definitions using `/hooks` in the CLI or **Settings** → **Hooks** in the desktop app. Register these definitions at one scope for each host to avoid repeated deliveries. See the [Codex hook reference](https://learn.chatgpt.com/docs/hooks).

The installed Codex plugin also exposes `record_note` and `save_image`. Trust the plugin’s `UserPromptSubmit` MCP hook and start a fresh turn before asking Codex to record something. For a screenshot, give it a project-relative PNG or JPEG path. The tools use the project, session, and turn supplied by Codex and return `historian_context_unavailable` when that context cannot be verified.

Both recorders capture bounded, redacted prompt and assistant excerpts, session boundaries, and selected edit, Git, build, and test events. The recorder uses the hook fields that the installed host supplies. It recognizes selected shell commands after a simple project-local `cd`, including `check` and `check:…` package scripts. When a compound shell call obscures the individual command outcome, Historian records it as unknown. For Bash, Historian reads a bounded portion of the local Codex session file and matches the completed execution event by thread, turn, and tool call ID. It keeps only the exit code and outcome from that event. If there is no verifiable match, such as in an ephemeral session without structured outcome metadata, the result stays unknown. `local status` reports the recorder and observed event kinds for the latest 20 captured sessions. Classic and Codex use separate session IDs within the same archive. Set `HISTORIAN_CAPTURE_MODE=manual` before launch to disable automatic capture while keeping the local commands available. Fallback capture does not submit background model requests. Its assisted reviews run on demand against local evidence.

## Verification

Run `bun test tests/fallback.test.ts` for recorder selection, clone isolation, manual evidence, offline export, and the local experiment workflow.

Run `bun test tests/exports.test.ts` for deterministic export and scope checks, `bun run verify:offline-reader` for Chromium with networking disabled, and `bun run verify:skills` to verify that Claude Code discovers the artifact skills.

Run `bun run test` for archive tests and `bun run verify:concurrency` for the multiprocess check. `bun run verify:capture-overhead` runs the warmed baseline and enabled Mod against the same mocked Claude event workload. Run `with-anthropic-credentials bun run verify:host-contract` when credentials are supplied through the local wrapper. The live rehearsal uses a disposable Claude configuration, two same-name clones, and a linked worktree. It requires Node.js, `expect`, and Chromium, and sends synthetic prompts to the configured Anthropic account. Set `HISTORIAN_CHROMIUM` to a different Chromium executable if needed.
