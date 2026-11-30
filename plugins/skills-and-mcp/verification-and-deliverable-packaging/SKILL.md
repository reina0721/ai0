---
name: verification-and-deliverable-packaging
description: >-
  Verify and package completed work for handoff. Use when delivering files,
  release candidates, test evidence, machine-readable results, documentation,
  or artifacts whose usability needs independent verification.
---

# Verification and Deliverable Packaging

1. Map every requested outcome to a file, observable behavior, or other check. Exercise the normal entry point and verify the output against the intended use.
2. Reconcile observed file changes and other side effects with the intended scope. For a background command, check its terminal state and exit code, then read the relevant output. Confirm a digest, size, and format when the downstream consumer depends on them.
3. Reopen the exact artifact being delivered. Use `agent.present_deliverable` if available to register that file in the final turn. Include only the requested artifacts and necessary supporting evidence.
4. Summarize verified behavior and any outstanding condition with the relevant artifact or evidence. Keep assumptions the recipient needs to reproduce the result.
