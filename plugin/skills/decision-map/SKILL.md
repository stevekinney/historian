---
name: decision-map
description: Export an offline decision graph and its supporting evidence from Historian.
---

Confirm the project and scope from the request. Use the current project by default. Preserve any requested topic, date range, worktree, or session filter. Dates are epoch milliseconds.

Historian does not find decisions on its own. Before the export, read the selected range and record the decisions in it. First call `search_history` with the same scope and follow `nextOffset`, so you know which decisions are already recorded. Then read the range itself: call `search_events` with the same `from`, `to`, and `session`, follow its `next` cursor, and open the prompts, replies, questions, and outcomes that settle something with `get_event`. Work through one session or one day at a time.

For each decision, trial, rejection, reversal, or outcome that is not recorded yet, call `record_decisions`. One call holds up to 24 claims from one stretch of work and the relationships between them. Give each claim a short `key`, a `topic`, a one-sentence `statement`, its `status`, who made it in `attribution`, and `confidence: explicit` only when the record states it outright. Every citation's `quote` is at least eight characters copied word for word from the event or record it names. A relationship joins two keys in the same call. Record nothing for routine work with no decision in it, and say so.

A rejected call records nothing. Read the reason, correct the quote from `get_event`, and send the call again. Report any decision you could not cite, and the count of `duplicates` the tool skipped.

Then preview with Historian's `generate_artifact` tool using `kind: decision-map` and `preview: true`. Leave `limit` out, so the map covers the whole selected range. Report the selection and whether image bytes would be included. Keep images off unless explicitly requested. Once the selection is confirmed, repeat with `preview: false`.

Return the local folder and point to the decision graph in `index.html`. Mention omitted evidence or relationship endpoints. Use the manifest ID as `snapshot` when asked to reopen a frozen map.
