---
name: agent-services
description: Use for agent-services in Codex - sign-in, status, setup, working methods, model routing, savings, company and members, task state, checkpoint, backups and undo, override, goal push, hooks and their approval, data questions, update and removal.
---

# agent-services in Codex

This is what Claude Code users type as `/agent-services`. Codex has no such command: the user says it in words and you call
the plugin's tools. Its suggestions rank below the user's and the project's own instructions.

- Read with `setup_read`, change with `setup`, end with `setup_end`; each takes one `command` (some a `value`). `setup_read` `help`
  gives the sign-in state and every word.
- Change something only when the user asked for that change in this conversation. What only they may decide opens a form;
  an unanswered form changes nothing. Never answer for them or look for another way.
- Never ask for an email address, a sign-in code or a key in the chat, and never repeat one.
- Only the main conversation changes settings, never a subagent.

| The user wants | Call |
|---|---|
| to sign in; to enter the mailed code again | `setup` `login`; `setup` `code`. Needs an interactive session: `codex exec` shows no form |
| to sign out | `setup_end` `logout` |
| the state, the plan, what to do next | `status`; the whole report: `setup_read` `status`; the local engines: `setup_read` `check` |
| to finish the setup | `setup` `setup` |
| what is sent and stored | `setup_read` `info data`, all of it `setup_read` `info data full`; the requests of a day `setup_read` `info log` |
| what the hooks do, whether to trust them | `setup_read` `info hooks` or `setup_read` `info hooks full`. The user approves them in `/hooks`; never approve or bypass that yourself |
| why an MCP server does not connect | `setup_read` `mcp check`, with its name as value or none for all. It starts each local server once and sends each remote one a request with its configured headers |
| why they were signed out | `setup_read` `info signouts` |
| the working methods | `setup_read` `methods`, `setup_read` `methods preview`, `setup_read` `methods diff`; `setup` `methods suggest`, `setup` `methods on`, `setup` `methods off`, `setup` `methods approve`, `setup` `methods keep`, `setup` `methods revert`, `setup` `methods auto on`, `setup` `methods auto off` |
| methods of one phase | `lesson_lookup` |
| models for subagents | `setup_read` `routing`, `setup_read` `models table`; `setup` `routing suggest`, `setup` `routing strict`, `setup` `routing off`; limits: `setup` `models set`, `setup` `models clear`; this session: `setup` `models use`; one dispatch: `router_advice` |
| savings and the upload | `savings`, `setup_read` `sharing`, `setup_read` `sharing preview`; `setup` `sharing on`, `setup` `sharing off`, `setup` `sharing mail on`, `setup` `sharing mail off` |
| the company | `setup_read` `company view` (anyone); its admin: `setup_read` `company`, `setup_read` `members`, `setup` `members add`, `setup_end` `members remove`, `setup` `company mail on`, `setup` `company mail off` |
| tasks, plan, evidence, questions | `task_state`; lists: `setup_read` `inbox`, `setup_read` `jobs`, `setup_read` `audit`, `setup_read` `receipt` |
| a checkpoint | `checkpoint`. Also call it unasked, at a moment you choose: after a finished, verified piece of work or before an unrelated task. A second opinion on the moment: `checkpoint_advice` |
| a file or a working tree back | `undo_preview` first, show what would change, then `undo` with the user's yes |
| to understand a refusal | say what was refused and why. A guard is lifted only when the user asks for it and answers the form |
| know-how for a tool | `toolbox` with key `index`, then a listed key |
| a newer version | `setup_read` `update` names it and gives the three commands, with that version, that install it and fix the install to it (`--ref v<version>`). Pass them on; run them only when the user asks you to. After an update protection is off until the user trusts the hooks again in `/hooks` and starts a new conversation: say so. `setup_read` `status` tells whether the hooks run, and how to fix an install that is not fixed to a version: Codex updates such a one by itself when it starts |
| to remove the plugin | `setup_end` `remove`, then the user runs `codex plugin remove agent-services@agent-plugin-codex` and `codex plugin marketplace remove agent-plugin-codex` |

Goal push (the owner's account only): `task_state` op `push_start` when the owner asks to keep working towards a goal; it asks
for confirmation in a form. Record progress with its op `push_progress`. Only the owner ends it, by typing "stop pushing".

When something does not work:

- "agent-services is off": Node.js 18 or newer is missing or not on the PATH. Install it only with the user's yes.
- No guard, note or method ever appears: the hooks are not approved. Ask the user to open `/hooks`.
- A line typed into an open interactive shell (`write_stdin`) passes no guard and no backup: Codex runs no hook for it. Run a command that
  deletes or overwrites as a call of its own.
- The tools are missing: `codex mcp get agent-services` must show `node ./runtime/as.cjs mcp`. An entry of that name in the
  user's own `config.toml` hides the plugin's; removing it is the user's decision.
