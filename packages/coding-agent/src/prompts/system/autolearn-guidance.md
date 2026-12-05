## Auto-Learn (experimental)

`manage_skill`: build reusable managed-skill library.
Managed skills: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced in future sessions like other skills.

For repeatable procedures worth codifying—setup sequences, debugging recipes, project-specific workflows—use `manage_skill` to `create` | `update` | `delete`.
Isolation: managed skills ONLY writable skills. NEVER edit user-authored skills in `~/.omp/agent/skills` or `.omp/skills`.
Capture sparingly, specifically: skill requires reuse; prefer enhancing existing managed skill to creating near-duplicate.
Before `update`, read the skill; integrate, dedupe, remove outdated info. Keep SKILL.md short (essential steps); put examples/incidents/long procedures in `references/` via `files`, linked `skill://<name>/references/<file>.md`. Capture the reusable rule, not the incident. Description: one sentence on when to use.
