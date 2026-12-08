# Historian requirements

Historian should let you open a project months later and answer three questions. What were we trying to do? What changed our minds? What evidence shows where we ended up? The unit a reader cares about is a decision or an episode of work. A Claude turn, a test result, a screenshot, and an explicit note can all supply evidence for the same episode.

Historian is also a teaching tool. It keeps a full record of how a project was built so that the steps can later be turned into a visual timeline with milestones, a step-by-step guide to how the application was built, and a review of the obstacles and frustrations met along the way. A decision log alone cannot support those, because a guide needs the commands that were run, the code that changed, and the failures that happened in between.

That history should also make the next project easier to run. A reader should be able to ask what would have improved the way work was taken in, scoped, designed, reviewed, or verified, and quickly get a short answer grounded in what actually happened. Useful answers carry forward practices that worked, identify avoidable rework or ambiguity, and propose a change the team can try and measure.

## Product boundary

These requirements cover the first installable release. The owner selected a personal archive per clone, shared by its linked worktrees, with portable exports. Historian preserves each recorded session's host transcript verbatim in the local archive and derives a searchable index of events from it. Redaction and path exclusions apply whenever content leaves the archive: in search results, exports, and model requests. Image support accepts existing files and screenshots produced by browser tools. The product records work it observes while enabled and evidence deliberately supplied to it. A commit observed during a turn establishes repository state. It cannot establish who made the change or why.

The first support target proposed here is local Claude Code CLI, interactive and headless, with Bun available to the plugin's companion process. Project, local, and user installations use the same package. Rendering an export requires only a browser or Markdown reader. Importing transcripts that already exist on the machine is supported for projects that have an archive. Team synchronization, native screen capture, and operating a browser are separate product choices.

### Owner decisions on the full record

The owner settled these on 2026-12-07, after an audit compared two archives with the host transcripts of the same sessions. They supersede the earlier bounded-excerpt boundary.

- **Full record**: the preserved transcript is the source of truth, and every derived record can be rebuilt from it. Earlier releases stored bounded excerpts and command families without the command text.
- **Verbatim storage**: preserved transcripts hold the host's exact bytes, compressed, readable only by the owner. Redaction happens on the way out, never at write.
- **Opt-in coverage**: Historian preserves sessions only in projects where it is installed and enabled. It never collects other projects' transcripts.
- **Synthesis on demand**: decisions are recorded when a reader asks for a retrospective or decision map, over the range they chose. The session the reader asks in reads the record and submits the decisions it finds with `record_decisions`, and Historian checks every citation. Historian sends no model request of its own, so the cost of synthesis is part of the session that asked. The per-turn background queue, its classifier, and its daily allowance are removed.

## A history a reader can trust

An **observation** records something Historian witnessed, with its source and scope. A **note** records an assertion deliberately supplied by a person or a model. A **claim** interprets one or more observations or notes. An **episode** groups related claims across turns or sessions. An **attachment** preserves an artifact as it looked at the time. A claim can cite a note from Claude, but authorship must remain visible. A person asking Claude to record something and Claude deciding on its own to write a note are distinguishable when the evidence establishes that distinction.

For example, a user proposes SQLite and a later tool call creates a schema. That supports “SQLite was proposed and tried.” A user message saying “Use SQLite for the archive because we need transactions” supports an accepted decision and its rationale. A later explicit reversal preserves both choices and their order. A quiet branch, an interrupted turn, or an unmentioned alternative supplies insufficient evidence of abandonment.

| ID | Required behavior | Acceptance evidence |
| --- | --- | --- |
| R01 | Install the same named plugin at project, local, or user scope. | In isolated Claude settings, a project install captures in A only, a user install captures separately in A and B, and overlapping scopes produce one logical observation per source. A local disable overrides enablement for that checkout. |
| R02 | Isolate projects, preserve worktree context, and keep the personal archive across plugin updates and uninstall. | Two independent clones of the same remote with the same basename and commit cannot read, attach to, or export each other's records. Linked worktrees share the archive but retain their own path identity, branch, and observed commit. A symlink and a nested directory in the same worktree resolve consistently. A non-Git launch works. Uninstall and reinstall preserve the archive. |
| R03 | Record session boundaries, turn requests and outcomes, selected tool activity, compaction, and subagent activity. | A fixture with a user prompt, a file change, a failed then passing test, a subagent, compaction, interruption, and resumption can be reconstructed in order within each stream. Missing boundaries are marked. Compaction or an interruption alone creates no decision. |
| R04 | Preserve authorship, event identity, and the limits of correlation. | Every evidence detail shows source, actor when known, time, session, and available turn, worktree and revision. Concurrent main and subagent turns stay distinct. A file edit followed by a commit is shown as a sequence unless a source establishes more. |
| R05 | Keep the record local and inspectable, and redact what leaves it. | Project settings expose capture status, pause/resume, exclusion rules, and excerpt limits for results. A fixture containing credential strings, credential files, private keys, URL credentials, and large tool output leaves none of the excluded content in logs, search results, model payloads, or exports, while the preserved transcript still holds the original bytes with owner-only permissions. Pause prevents preservation, indexing, and model requests until resumed. |
| R06 | When a reader asks for a retrospective or decision map, the session they ask in reads the selected range of the record and records the decisions it finds as readable, revisable history. Historian sends no model request of its own. | Asking over a range that contains routine work and two decisions records both decisions with evidence, and a routine-only range records no decision. Repeating the request adds no second claim with the same statement, status and sources. A decision can cite an event in the full record or a recorded note, and every quote is checked word for word against its source. A malformed submission or an invalid citation records nothing, leaves the evidence accessible, and returns its reason. The export holds every decision, note and image in the selected range with the activity they cite, and says how much it left out. |
| R07 | Preserve proposals, choices, reversals, rejected and abandoned directions, alternatives, rationale, and outcomes. | A fixture containing a proposal, trial, adoption, reversal, abandonment, and later revisit preserves the sequence. Each claimed transition and reason cites supporting evidence. Ambiguity is labeled; a missing reason displays as unknown. An amendment preserves the original record and changes subsequent narratives. |
| R08 | Let Claude deliberately record, correct, and retrieve project history through MCP. | A real MCP client can record a decision, attach a same-project evidence reference, append a correction, search, and retrieve the result. A retry with the same operation identity returns the original receipt. Invalid, stale, or foreign references return a structured error. Explicit writes retain provenance distinct from automatic observations. |
| R09 | Preserve existing images and browser-produced screenshots at the point of use. | Given a real PNG or JPEG from an allowed project location, the archive returns an attachment ID, media type, dimensions, byte count, and digest. Replacing or removing the original leaves the archived image readable. Reattaching the same bytes reuses the project-local blob and allows distinct captions or links. Malformed, oversized, and escaping paths are refused. |
| R10 | Generate a cited chronological narrative for a selected range or topic. | A skill produces a portable Markdown retrospective grouped into episodes with goals, choices, evidence, consequences, reversals, unresolved questions, and coverage gaps where applicable. Each factual claim resolves to an included evidence detail. The reader can follow a screenshot link offline. |
| R11 | Generate a timeline and a decision graph from the same records. | An offline HTML view shows parallel sessions/worktrees on a timeline and explicit typed relationships in a decision graph. Every node opens evidence; every relationship identifies its source. The graph distinguishes adoption, revision, and abandonment with text as well as color. The same information is available by keyboard in a table. |
| R12 | Make historical artifacts reproducible, portable, and private by default. | A bounded export includes a manifest, Markdown, HTML, data, and only selected evidence and images. A clean browser opens it from disk with networking disabled. Exporting a frozen selection twice with the same renderer yields equivalent content and stable IDs. A narrow export preserves redaction and never includes unrelated project data or absolute home paths. |
| R13 | Handle concurrent writers, duplicate events, and interruption. | Two sessions can record concurrently. Replaying source events produces one observation per source. Killing a writer at each persistence boundary leaves acknowledged evidence recoverable, and a decision set is recorded whole or not at all. Historian makes no model call, so prompts and tools run and the evidence stays queryable whether or not a model can be reached. |
| R14 | Give the owner lifecycle controls and visibility into what is missing. | Status reports the bound project, capture state, last successful write, the count of recorded decisions, last failure, and known gaps. A user-initiated project purge removes that project's evidence, derivatives and local blobs. Other archives and user-owned exports keep their contents. |
| R15 | Make routine capture quiet and later artifact generation discoverable. | Normal turns add no Historian prompt or new Claude turn. A user can ask for a retrospective or a decision map, choose a range and scope, preview the selection and optional images, and receive a local export path. A first-run guide demonstrates recording a note, attaching a screenshot, and reading an export. |
| R16 | Turn project history into actionable lessons about intake, work review, design, and code review. | One skill invocation over a selected project, topic, or period produces a short review with cited observations, labeled hypotheses, and a bounded set of proposed experiments with success measures. A fixture covers an intake clarification, a plan-review correction, a design decision, a code-review finding, and a later outcome. The review cites each supported lesson, labels gaps in evidence, and keeps an isolated counterexample visible when it limits a pattern. |
| R17 | Preserve each recorded session's complete host transcript. | After a fixture session with a main thread, two subagents, a stored tool result, and a workflow file ends, the archive holds a byte-identical copy of every file, verified by digest. Killing the host mid-session and starting the next session preserves the remainder. Preserving twice stores nothing new. Purge removes the preserved files, and pause stops preservation. Claude Code and Codex sessions are both covered. |
| R18 | Derive one event per thing that happened, keyed by the host's own identifiers. | Indexing the fixture yields exactly one event for every prompt, reply, tool call, tool result, subagent start, question, and answer in it, each carrying the transcript message or tool-call ID. Deleting the index and rebuilding it from the preserved files yields the same events. |
| R19 | Record where work happened. | An event from a tool that ran in a linked worktree or another repository carries that directory, its repository, and its branch, never the session root's. A commit event carries the commit ID and message. |
| R20 | Find events by what they are. | Full-text search over the index accepts filters for kind, actor, tool, outcome, repository, branch, agent, session, and time, and returns matches in order with stable pagination past 100 records. |
| R21 | Generate a step-by-step guide and an obstacle review from the record. | One request over a range produces a guide whose steps cite the commands, changes, and commits they describe, and a second produces a list of failures, repeated corrections, interruptions, and denied actions with counts and citations. |

## Findings from the 2026-12-07 audit

The audit compared the Readyset archive (4,625 records over four days) and the Lincoln Dads archive with the host transcripts of the same sessions. In the largest session the transcript held 6,835 tool calls and the archive held 745. Each row below is one finding and the binary check that closes it. A check runs against a synthetic transcript fixture in the test suite. The counts in the Finding column come from the audited sessions and are reproduced locally, because real transcripts are never committed.

| ID | Finding | Closed when |
| --- | --- | --- |
| F01 | 11% of tool calls were recorded. Reads, searches, issue-tracker writes, browser actions, and web fetches left nothing. | Every tool call in the fixture has an event (R18). |
| F02 | Shell rows held a family (`git`, `test`, `build`) and no command text. 3,746 of 4,363 shell commands left nothing. | A command event carries the full command and its working directory. |
| F03 | 186 tool calls failed and none was recorded as an error. 567 of 617 recorded shell outcomes were `unknown`. | Every failed tool result has outcome `error` and its message. No event derived from a transcript has outcome `unknown`. |
| F04 | 21 questions put to the owner, and their answers, were absent. | Every question has a question event and an answer event carrying the chosen options. |
| F05 | At least 67 commits and 144 pull request commands left nothing, and recorded Git rows had no commit ID. | A commit event carries the commit ID, message, and branch. A pull request event carries its number or URL. |
| F06 | An edit recorded a path and no content. Edits outside the session root were dropped. | An edit event carries the change itself, wherever the file is. |
| F07 | Branch and commit were read from the session root, so 116 edits in agent worktrees were stamped `main`. | R19. |
| F08 | About 1,060 commands in one session ran in another repository with nothing to say so. | R19, and search can filter by repository. Met for directories that exist when first indexed. An imported session's removed worktree has no repository unless it sat inside one. |
| F09 | Main-thread turn starts had actor `unknown`, and 368 of 442 were task notifications. | An event's actor distinguishes the person from a host notification, the model, and a subagent. |
| F10 | 93 of 325 subagent briefs and 221 of 321 subagent reports were cut at 2,048 bytes. | The full text of every message is retrievable from the index. |
| F11 | 744 of 766 replies were stored twice. | One event per transcript message. |
| F12 | A subagent start recorded no description, type, or prompt. | A subagent event carries all three and links to the child's events. |
| F13 | Search matched substrings and filtered only by kind, session, worktree, and time. | R20. |
| F14 | An export held at most 100 records, a few minutes of a four-day project. | An export of a selected range includes every human prompt in it exactly once and reports no selection limit. |
| F15 | Markdown exports contained escaped HTML entities such as `&#39;`. | The fixture export's Markdown contains no HTML entity for a character Markdown can hold. |
| F16 | The timeline had no milestones. | The timeline marks commits, merged pull requests, explicit notes, and failures, each linked to its event. |
| F17 | 687 of 759 synthesis jobs were pending, and the 33 claims produced included repeats. | R06. No synthesis job table remains. A claim with the same statement, status and sources is not recorded twice. The repeats found were reworded, so the skills also read the recorded decisions before adding any. |
| F18 | 20 of 80 classifier requests failed with no recorded cause. | The classifier is removed with the background queue. A rejected submission returns its reason to the session that sent it. |
| F19 | Status counted 311 lost events and itemized 27. | Status reports, per session, whether the preserved transcript is complete and how many of its messages are indexed. The cause of the uncounted losses is identified and recorded in the implementation plan. |
| F20 | One Codex archive showed 86 turn starts against 52 completions, with every outcome `unknown`. | Codex sessions are preserved and indexed from their session files, and the fixture's starts equal its completions. |
| F21 | Two archives exist for one project path, and the newer does not contain the older. | Status names every other archive recorded for the same project path, and a documented command reads history across them. |
| F22 | Installs used a retired plugin ID, and nothing had been recorded for four days. | A release is installed under `historian@stevekinney` in each opted-in project, and a live session there appears in status with a preserved transcript. This step changes the owner's settings and waits for their confirmation. |
| F23 | Pause, purge, and exclusions covered only database rows. | R05 and R17. |
| F24 | A Codex backfill read one folder of a store nested by date, took every project's sessions in it, named sessions after their files where the hooks use the bare ID, and could not read compressed files. | A Codex backfill of a dated store with a compressed file, a child agent, and another project's session keeps only this project's sessions under `codex:<id>`, and a session's captures and transcript show as one session. |

## Process retrospectives

Ask “What should we change about intake next time?” or “Which review findings would have been cheaper to catch at design time?” Historian should help locate the original request, what a review caught, what changed, and what was later verified. A useful result might propose moving a data migration question into intake after several episodes show late revisions, then suggest measuring how often implementation begins with that question open.

An observation names what the archive supports. A hypothesis describes a possible explanation. A proposed experiment names a specific practice to try and how to tell whether it helped. A single case can motivate an experiment. A recurring pattern requires distinct episodes, and a timing or causal conclusion requires evidence beyond event order. Report when the archive lacks relevant design or review records, including when work occurred outside the observed sessions.

## What the reader sees

An episode can read “We tried nightly snapshots after the first large import. When the interrupted-import test lost the last batch, we adopted per-turn commits.” The first sentence links to the proposal and trial. The second links to the failed test and the explicit adoption. If the failure and the decision merely happened close together, render those facts as separate sentences. The relationship is part of the historical claim and needs its own support.

This illustrative graph shows how the timeline and decision view answer different questions. Dates place evidence on the timeline. Named, supported relationships place edges in the graph.

```mermaid
flowchart LR
    proposal["Proposal · nightly snapshots"] -->|tried in| trial["Import experiment"]
    trial -->|produced| failure["Interrupted-import test failed"]
    failure -->|cited in| decision["Decision · commit per turn"]
    decision -->|supersedes| proposal
    screenshot["Screenshot · recovered batch"] -->|illustrates| outcome["Recovery verified"]
    outcome -->|checks| decision
```

The implementation plan defines the evidence sources, storage contract, tool surface, and executable gates for these requirements. [Implementation plan](./IMPLEMENTATION-PLAN.md)
