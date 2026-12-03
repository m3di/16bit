---
description: Run one iteration of the sprint loop
---

Run one pass of "The sprint loop" in `docs/WORKFLOW.md`, using the settings recorded at the top of that file. The board is the Build hub: read it with your `build-lead` MCP tools, starting from the Board's `digest` (`folderId: "build-board"`). Pull requests, CI and verdicts are on GitHub. If the hub's tools are missing or fail, stop and tell the maintainer.

- Read comment changes (the `comments` of `get_changes`) and your mentions (`list_mentions`) from where the previous pass ended. Answer what mentions `agent-lead`, and route each mention of a role that isn't running.
- Dispatch subagents by role with the task's item ID (for example `issue-206`) or the pull request number, and a `seq` for their `list_mentions` (the `after` this pass read from (where the previous pass ended), not this pass's high-water mark; when the role has an unanswered mention held for later, a `seq` just below the oldest such mention), and nothing else they could read from the hub or GitHub themselves. A dispatch note is a comment on the task mentioning the role (`<@agent-<role>>`). Run independent ones in parallel, up to the parallel limit.
- Every write you make to the hub (a new task, a stage move, a merge, "Needs maintainer") carries a `cause` whose note starts with `[lead]`, and every comment you post starts with `[lead]`. A new task's acceptance criteria go in its Description.
- Never dispatch the reviewer on a pull request whose author role is also reviewing it, and never merge a gated change without the maintainer's explicit yes.
- After the pass, give the maintainer the summary, and run `pnpm team:backup` from the main checkout.

Keep looping only if the maintainer asked for continuous running. Otherwise stop after one pass and say what the next pass would do.

Stop early and tell the maintainer if the milestone's exit criteria are met, if everything left is waiting on them, or if the same failure has happened twice.
