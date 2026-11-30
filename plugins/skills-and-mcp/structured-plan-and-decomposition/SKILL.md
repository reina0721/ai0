---
name: structured-plan-and-decomposition
description: >-
  Decompose a complex assignment into executable steps with dependencies,
  verification, and decisions. Use for implementation plans, staged migrations,
  work spanning several systems, or a plan the user requests for review.
---

# Structured Plan and Decomposition

1. Record the intended outcome, constraints, and completion evidence. Inspect relevant code and available tools before deciding scope.
2. Separate tasks with clear ownership and dependencies. Assign bounded read-only investigations with `agent.delegate_subagent` or `agent.spawn_background_subagent` where available. Include the evidence each delegate should return. Use the task's subagent ID to follow up if new evidence changes its question.
3. Record the plan with `agent.update_plan` when available. Where a material choice genuinely requires the Owner, use `agent.ask_user` with focused options and continue independent work.
4. When the user asked to approve the plan before implementation, use the `plan_review` question intent if available. Include what each option authorizes. Wait for that approval before the dependent steps.
5. Tie each implementation step to a concrete check. Update the plan on evidence and report what remains at the chosen level of execution.
