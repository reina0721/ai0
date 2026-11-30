---
name: codebase-architecture-review
description: >-
  Trace software architecture and review change proposals against an existing
  codebase. Use for module boundaries, data flow, lifecycle, backward compatibility,
  architectural risk, and architectural review of a repository or subsystem.
---

# Codebase Architecture Review

1. Define the scope and verify the entry points with `workspace.search_files`, file reads, and LSP definitions and references if available. Trace each main path through its boundaries, state transitions, and failure handling.
2. Check ownership of persistent state, work cancellation, permissions, and compatibility with existing consumers. Inspect `workspace.git_status_diff` for the proposed change. Use `workspace.git_log` or `workspace.git_blame` when history changes the conclusion. Use a read-only delegate for an independent trace if the review spans several boundaries.
3. Read [the review severity rubric](references/review-severity-rubric.md) for findings. Tie each issue to a file, a reachable scenario, and an impact. Distinguish observed behavior from a hypothesis and note any unverified integration.
4. Lead with findings ordered by severity. Summarize the architecture only to explain the findings and tradeoffs the user asked about.
