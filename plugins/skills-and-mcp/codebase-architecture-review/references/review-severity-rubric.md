# Review severity rubric

| Severity | Evidence |
| --- | --- |
| Critical | A supported path can cause unauthorized access, irreversible loss, or complete outage without a usable recovery. |
| High | A common supported path breaks, bypasses an authority boundary, or leaves persistent state inconsistent. |
| Medium | A significant edge case, migration, or integration can fail and has a practical workaround. |
| Low | A localized issue has a concrete impact and narrow scope. |

For each finding, record the affected path and line, triggering conditions, expected and observed behavior, and a focused correction. Cite evidence from the reviewed code or a verification receipt. Put open questions separately when the answer may change a finding’s impact.
