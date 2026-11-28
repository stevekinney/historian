# Historian requirements

Historian should let you open a project months later and answer three questions. What were we trying to do? What changed our minds? What evidence shows where we ended up? The unit a reader cares about is a decision or an episode of work. A Claude turn, a test result, a screenshot, and an explicit note can all supply evidence for the same episode.

That history should also make the next project easier to run. A reader should be able to ask what would have improved the way work was taken in, scoped, designed, reviewed, or verified, and quickly get a short answer grounded in what actually happened. Useful answers carry forward practices that worked, identify avoidable rework or ambiguity, and propose a change the team can try and measure.

## Product boundary

These requirements cover the first installable release. The owner selected a personal archive per clone, shared by its linked worktrees, with portable exports. Automatic capture keeps bounded, redacted excerpts, links, and outcomes. Image support accepts existing files and screenshots produced by browser tools. The product records work it observes while enabled and evidence deliberately supplied to it. A commit observed during a turn establishes repository state. It cannot establish who made the change or why.

The first support target proposed here is local Claude Code CLI, interactive and headless, with Bun available to the plugin's companion process. Project, local, and user installations use the same package. Rendering an export requires only a browser or Markdown reader. Team synchronization, historical transcript import, native screen capture, and operating a browser are separate product choices.

## A history a reader can trust

An **observation** records something Historian witnessed, with its source and scope. A **note** records an assertion deliberately supplied by a person or a model. A **claim** interprets one or more observations or notes. An **episode** groups related claims across turns or sessions. An **attachment** preserves an artifact as it looked at the time. A claim can cite a note from Claude, but authorship must remain visible. A person asking Claude to record something and Claude deciding on its own to write a note are distinguishable when the evidence establishes that distinction.

For example, a user proposes SQLite and a later tool call creates a schema. That supports “SQLite was proposed and tried.” A user message saying “Use SQLite for the archive because we need transactions” supports an accepted decision and its rationale. A later explicit reversal preserves both choices and their order. A quiet branch, an interrupted turn, or an unmentioned alternative supplies insufficient evidence of abandonment.

| ID | Required behavior | Acceptance evidence |
| --- | --- | --- |
| R01 | Install the same named plugin at project, local, or user scope. | In isolated Claude settings, a project install captures in A only, a user install captures separately in A and B, and overlapping scopes produce one logical observation per source. A local disable overrides enablement for that checkout. |
| R02 | Isolate projects, preserve worktree context, and keep the personal archive across plugin updates and uninstall. | Two independent clones of the same remote with the same basename and commit cannot read, attach to, or export each other's records. Linked worktrees share the archive but retain their own path identity, branch, and observed commit. A symlink and a nested directory in the same worktree resolve consistently. A non-Git launch works. Uninstall and reinstall preserve the archive. |
| R03 | Record session boundaries, turn requests and outcomes, selected tool activity, compaction, and subagent activity. | A fixture with a user prompt, a file change, a failed then passing test, a subagent, compaction, interruption, and resumption can be reconstructed in order within each stream. Missing boundaries are marked. Compaction or an interruption alone creates no decision. |
| R04 | Preserve authorship, event identity, and the limits of correlation. | Every evidence detail shows source, actor when known, time, session, and available turn, worktree and revision. Concurrent main and subagent turns stay distinct. A file edit followed by a commit is shown as a sequence unless a source establishes more. |
| R05 | Keep capture local, bounded, and inspectable. | Project settings expose capture status, pause/resume, exclusion rules, excerpt limits, and automatic model-call limits. A fixture containing credential strings, credential files, private keys, URL credentials, large tool output, and thinking blocks leaves none of the excluded content in the archive, logs, model payloads, or exports. Pause prevents collection and new synthesis requests until resumed. |
| R06 | Use the built-in model client to turn batches of signals into readable, revisable history. | A mixed batch containing routine work and two decisions produces both decisions with evidence. A routine-only batch produces no decision. An unavailable model, unrecognized label, malformed response, or invalid citation leaves the evidence accessible and the job visibly pending or failed. |
| R07 | Preserve proposals, choices, reversals, rejected and abandoned directions, alternatives, rationale, and outcomes. | A fixture containing a proposal, trial, adoption, reversal, abandonment, and later revisit preserves the sequence. Each claimed transition and reason cites supporting evidence. Ambiguity is labeled; a missing reason displays as unknown. An amendment preserves the original record and changes subsequent narratives. |
| R08 | Let Claude deliberately record, correct, and retrieve project history through MCP. | A real MCP client can record a decision, attach a same-project evidence reference, append a correction, search, and retrieve the result. A retry with the same operation identity returns the original receipt. Invalid, stale, or foreign references return a structured error. Explicit writes retain provenance distinct from automatic observations. |
| R09 | Preserve existing images and browser-produced screenshots at the point of use. | Given a real PNG or JPEG from an allowed project location, the archive returns an attachment ID, media type, dimensions, byte count, and digest. Replacing or removing the original leaves the archived image readable. Reattaching the same bytes reuses the project-local blob and allows distinct captions or links. Malformed, oversized, and escaping paths are refused. |
| R10 | Generate a cited chronological narrative for a selected range or topic. | A skill produces a portable Markdown retrospective grouped into episodes with goals, choices, evidence, consequences, reversals, unresolved questions, and coverage gaps where applicable. Each factual claim resolves to an included evidence detail. The reader can follow a screenshot link offline. |
| R11 | Generate a timeline and a decision graph from the same records. | An offline HTML view shows parallel sessions/worktrees on a timeline and explicit typed relationships in a decision graph. Every node opens evidence; every relationship identifies its source. The graph distinguishes adoption, revision, and abandonment with text as well as color. The same information is available by keyboard in a table. |
| R12 | Make historical artifacts reproducible, portable, and private by default. | A bounded export includes a manifest, Markdown, HTML, data, and only selected evidence and images. A clean browser opens it from disk with networking disabled. Exporting a frozen selection twice with the same renderer yields equivalent content and stable IDs. A narrow export preserves redaction and never includes unrelated project data or absolute home paths. |
| R13 | Handle concurrent writers, duplicate events, interruption, and model cost. | Two sessions can record concurrently. Replaying source events produces one observation per source. Killing a worker at each persistence boundary leaves acknowledged evidence recoverable. With model calls delayed or disabled, prompts and tools still run and the evidence remains queryable. Reaching the configured budget stops new automatic model calls. |
| R14 | Give the owner lifecycle controls and visibility into what is missing. | Status reports the bound project, capture state, last successful write, synthesis backlog, last failure, and known gaps. A user-initiated project purge removes that project's evidence, derivatives, pending jobs and local blobs. Other archives and user-owned exports keep their contents. |
| R15 | Make routine capture quiet and later artifact generation discoverable. | Normal turns add no Historian prompt or new Claude turn. A user can ask for a retrospective or a decision map, choose a range and scope, preview the selection and optional images, and receive a local export path. A first-run guide demonstrates recording a note, attaching a screenshot, and reading an export. |
| R16 | Turn project history into actionable lessons about intake, work review, design, and code review. | One skill invocation over a selected project, topic, or period produces a short review with cited observations, labeled hypotheses, and a bounded set of proposed experiments with success measures. A fixture covers an intake clarification, a plan-review correction, a design decision, a code-review finding, and a later outcome. The review cites each supported lesson, labels gaps in evidence, and keeps an isolated counterexample visible when it limits a pattern. |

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
