Managed skill: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced as a normal skill in future sessions.

Use: repeatable procedures worth codifying — setup sequence, debugging recipe, project-specific workflow.
User-authored skills separate; tool NEVER edits them.

- `action: "create"` — fails if skill exists.
- `action: "update"` — overwrites body; fails if skill absent.
- `action: "delete"` — fails if skill absent.

`name`: kebab-case (lowercase letters, digits, hyphens).
`description`: specific; drives discovery.
No frontmatter in `body`; generated from `name` and `description`.

`files`: optional `{path, content}[]`, `path` = `references/<name>.md` (flat, ≤64KB). Writes/updates those files; empty `content` deletes one; unspecified references kept.
Before `update`, read the skill: integrate into the relevant section, dedupe, delete outdated info. Keep SKILL.md compact (essential steps, ~500–1,500 tokens); move examples, incidents, long procedures to `references/`, linked as `skill://<name>/references/<file>.md`. Extract the reusable rule, not the incident. `description`: one sentence, when to use.
Result `restructure_required` (SKILL.md >6,000 bytes or description >300 chars): saved intact; one automatic follow-up turn asks you to split it. Move, never drop.
