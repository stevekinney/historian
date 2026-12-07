---
name: timeline
description: Export a visual timeline of a project's development from Historian, with its commits, pull requests, merges, notes, and failures marked. Use when asked for a timeline, the milestones, or what happened when.
---

Confirm the project and range from the request. Use the current project and its whole record by default. Translate calendar bounds to epoch milliseconds for `from` and `to`. Pass `session`, `repository`, or `branch` only when the user asks for one.

Call Historian's `generate_artifact` tool with `kind: timeline` and `preview: true`. Report the range, the number of sessions, and the counts it returns. If the count of events is zero, say so and stop. Otherwise call the tool again with the same selection and `preview: false`.

Return the local folder and point to `index.html` for the chart and `history.md` for the same milestones as text. The chart has one row per day in UTC. Bars show activity in each hour, and each mark links to its event.

When the user wants the milestones explained, read `history.md` and open the events that matter with `get_event`, using the ID beside each one. Say what each milestone delivered in a sentence, and cite its event ID. A commit whose ID was never printed in the session has no ID in the record. Say that plainly when it comes up.
