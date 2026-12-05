Automated restructure turn — not a user reply; user has not responded. Do not treat this prompt as their answer or approval.

Managed skill "{{name}}" exceeds the compact skill budget (SKILL.md over ~6,000 bytes or description over ~300 characters). Its current content is below. Call `manage_skill` `update` with a compact SKILL.md (one-sentence description, essential steps, links) and `files` moving the rest into flat `references/<file>.md` files, linked as `skill://{{name}}/references/<file>.md`. Move content, do not drop it.

Existing reference files: {{references}}

Current SKILL.md:

{{content}}

Then stop. Do not run other tools, resume prior work, or produce a continuation reply.
