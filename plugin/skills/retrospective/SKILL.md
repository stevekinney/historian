---
name: retrospective
description: Export a cited Historian retrospective for a project, topic, or date range.
---

Confirm the project and scope from the request. Use the current project by default. Translate calendar bounds to epoch milliseconds and preserve any requested worktree, session, topic, or date filter.

Historian does not find decisions on its own. Before the export, read the selected range and record the decisions in it. First call `search_history` with the same scope and follow `nextOffset`, so you know which decisions are already recorded. Then read the range itself: call `search_events` with the same `from`, `to`, and `session`, follow its `next` cursor, and open the prompts, replies, questions, and outcomes that settle something with `get_event`. An event ID opens with `get_event` and a record ID from `search_history` opens with `get_history`. Work through one session or one day at a time.

For each decision, trial, rejection, reversal, or outcome that is not recorded yet, call `record_decisions`. One call holds up to 24 claims from one stretch of work and the relationships between them. Give each claim a short `key`, a `topic`, a one-sentence `statement`, its `status`, who made it in `attribution`, and `confidence: explicit` only when the record states it outright. Every citation's `quote` is at least eight characters copied word for word from the event or record it names: an event's title, body, or output as `get_event` returns them, or a record's text as `get_history` returns it. The answer a person gave to a question is theirs (`attribution: user`), what a command printed is the tool's, and the rest belongs to the event's actor. A relationship joins two keys in the same call. Record nothing for routine work with no decision in it, and say so.

A rejected call records nothing. Read the reason, correct the quote from `get_event`, and send the call again. Report any decision you could not cite, the count of `duplicates` the tool skipped, and the count of `unlinked` relationships it left out because they named a decision that was already recorded.

Then call Historian's `generate_artifact` tool with `kind: retrospective` and `preview: true`. Leave `limit` out, so the export holds every decision, note, and image in the selected range with the activity they cite. Pass `limit` only when the user asks for the latest records of every kind. Show which records would be included and whether images would be included. Keep images off unless explicitly requested. Once the selection is confirmed, call the tool with the same selection and `preview: false`.

Return the local folder, identify `history.md` and `index.html`, and mention any omitted evidence. A saved manifest ID can reopen a frozen export through the `snapshot` field.
