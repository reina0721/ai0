---
name: root-cause-debugging
description: >-
  Diagnose a defect using reproducible evidence and a focused correction. Use for
  failing tests, intermittent behavior, regressions, crashes, unexpected results,
  or a reported symptom whose cause has not been established.
---

# Root Cause Debugging

1. Capture the observed behavior and the expected contract. Locate the smallest safe reproduction and record inputs, environment, meaningful logs, and the exact failure.
2. Follow the causal path from the normal entry point. Compare success and failure cases. Check recent changes only where they intersect the path.
3. For multiple plausible explanations, read [the hypothesis loop](references/hypothesis-loop.md). Change one variable and collect evidence at the point where the hypotheses predict different results.
4. Make the smallest correction to the established cause. Verify the original reproduction, nearest existing checks, and any affected compatibility or retry path.
5. Report the causal chain, correction, and verification. If evidence is inconclusive, identify the missing observation.
