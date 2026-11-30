---
name: skill-and-extension-authoring
description: >-
  Author or update 本项目 extensions and portable SKILL.md manuals. Use for plugin
  manifests, SDK facet integration, skill YAML, progressive resources, or
  validating a skill or extension against its host's contracts.
---

# Skill and Extension Authoring

1. Decide whether the user needs a procedure, data connector, or executable capability. Use a SKILL.md for a reusable procedure. Use the SDK facet contract when behavior needs executable code.
2. Follow [the 本项目 extension contracts](references/kernelbrand-extension-contracts.md) for metadata, permissions, resource paths, and verification. Use a clear trigger in the skill description and include only the steps that require domain knowledge.
3. Put decision tables, templates, and examples in referenced resources. Keep the entrypoint concise. Test discovery from the intended directory, activation by the intended caller, and any expected resource read.
4. For plugins, trace permissions from the Owner configuration through the facet to the action. Validate the manifest and run the repository boundary and integration checks.
