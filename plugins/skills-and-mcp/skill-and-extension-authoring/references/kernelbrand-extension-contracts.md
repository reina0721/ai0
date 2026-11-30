# 本项目 extension contracts

- For a portable skill, use UTF-8 `SKILL.md` with YAML `name` and `description`. The lowercase hyphenated name matches its directory. Configure an invocation flag only when the workflow needs it. Keep user arguments in the user input lane.
- Store bounded text in `references/`, `templates/`, `examples/`, or `assets/`. Link explicit relative paths from the manual and test `agent.read_skill_resource` after activation.
- Declare plugin facets and requested permissions in `kernelbrand.extension.json`. Use public SDK contracts. Treat emitted content, external responses, and proposed state mutations according to host policy and provenance.
- Inspect the repository’s 13 architecture invariants and run `pnpm verify:boundaries` from the repository root. Also exercise the actual mounting, turn, and teardown paths for the changed capability.
