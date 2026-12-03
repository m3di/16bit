---
description: Summarise the board from the Build hub and say what is blocked
---

Give the maintainer a standup for the current sprint. Read the state from the Build hub through your `build-lead` MCP tools, and pull requests from GitHub with `gh`; do not rely on memory.

1. Call `digest` with `folderId: "build-board"`. The Board's digest is the standup: the current sprint by stage, what needs the maintainer, and the claims. If the tools are missing or fail, say so and stop: the team stack may be down (`pnpm team:up`, README "The team stack").
2. Read what changed since the last standup with `get_changes` (from its `seq` when you have it), its `comments` included, and the lead's mentions with `list_mentions` from the same `seq`.
3. List open pull requests with `gh pr list` and their CI, review and QA labels.

Report, briefly:

1. **Progress:** tasks by stage, as counts and a short list of what moved since the last standup, with the cause notes and comments that matter.
2. **In flight:** each open pull request with its task (BLD number), CI status, review verdict, and QA status.
3. **Waiting on you:** every task with "Needs maintainer", every comment mentioning `maintainer`, and every pull request labelled `needs-human`, with the question in one sentence each.
4. **Blocked:** anything stuck, and why. A claim shown as stale on a task in progress means its agent stopped. A comment mentioning a role or the lead that nobody has answered is a blocker too.
5. **Next:** what `/sprint` would start now.
6. **Exit criteria:** the milestone's criteria from `docs/ROADMAP.md`, each marked met or not met.

Do not start or change any work. This command only reports.
