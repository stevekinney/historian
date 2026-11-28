---
name: record-history
description: Record a project decision, correction, experiment outcome, or existing screenshot in Historian when asked.
---

Use Historian's `record_note` for a short factual note. Preserve uncertainty and distinguish a proposed direction from an accepted decision. For an existing screenshot, use `save_image` with its path relative to the project root and a caption that explains what it shows. The host supplies the current project and session. Use the returned receipt to confirm the write.
