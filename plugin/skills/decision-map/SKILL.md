---
name: decision-map
description: Export an offline decision graph and its supporting evidence from Historian.
---

Confirm the project and scope from the request. Use the current project by default. Preserve any requested topic, date range, worktree, or session filter. Dates are epoch milliseconds.

Preview with Historian's `generate_artifact` tool using `kind: decision-map` and `preview: true`. Report the selection and whether image bytes would be included. Keep images off unless explicitly requested. Once the selection is confirmed, repeat with `preview: false`.

Return the local folder and point to the decision graph in `index.html`. Mention omitted evidence or relationship endpoints. Use the manifest ID as `snapshot` when asked to reopen a frozen map.
