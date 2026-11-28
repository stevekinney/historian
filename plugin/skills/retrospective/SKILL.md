---
name: retrospective
description: Export a cited Historian retrospective for a project, topic, or date range.
---

Confirm the project and scope from the request. Use the current project by default. Translate calendar bounds to epoch milliseconds and preserve any requested worktree, session, topic, or date filter.

Call Historian's `generate_artifact` tool with `kind: retrospective` and `preview: true`. Show which records would be included and whether images would be included. Keep images off unless explicitly requested. Once the selection is confirmed, call the tool with the same selection and `preview: false`.

Return the local folder, identify `history.md` and `index.html`, and mention any omitted evidence. A saved manifest ID can reopen a frozen export through the `snapshot` field.
