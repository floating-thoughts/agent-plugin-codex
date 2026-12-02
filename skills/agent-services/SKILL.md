---
name: agent-services
description: Sign in to agent-services in Codex, trust its hooks, check its status and read or change the methods choice. Use when the user asks about agent-services, when its tools are missing, when no agent-services methods arrived at session start, or when they want to see what its hooks send.
---

# agent-services in Codex

agent-services adds working methods to each Codex thread (once; the server remembers a thread for 2 hours from
that delivery or until it restarts, so a long thread can get them again) and advises which model and reasoning effort a
`spawn_agent` call should use. It runs on the agent-services server through a remote MCP connection; nothing runs
on this machine. All of it is an agent-services suggestion, not the user's own instruction.

## Sign in

- CLI: the user runs `codex mcp login agent-services`. A browser page asks for the account email and a one-time
  code.
- When the agent-services tools are missing, do not ask the user to sign in again straight away: an account has
  one seat, and the newest sign-in takes it and ends the other harness's sign-in. First check
  `codex mcp get agent-services` (or the MCP status in Codex). A 401 means signed out, the sign-in expired, or the
  seat moved to another sign-in (the Claude Code plugin or another Codex). Only then suggest
  `codex mcp login agent-services`, warning that it ends the other sign-in on the same account. A signed-out
  `codex exec` shows no hint.
- Desktop app: the sign-in page opens when the plugin is installed or enabled.
- Install: `codex plugin marketplace add floating-thoughts/agent-plugin-codex`, then
  `codex plugin add agent-services@agent-plugin-codex` (or `/plugins` in Codex). Start a new session afterwards.
- Update: users who already added the marketplace upgrade with `codex plugin marketplace upgrade agent-plugin-codex`;
  adding it again fails with 'already added from a different source'. After every update, trust the hooks again
  (below); until then the hooks are skipped (the MCP tools still work while signed in).
- One account has one seat, shared by Codex and the Claude Code plugin: signing in from Codex ends the Claude Code
  plugin's session on that account, and signing in there ends the Codex sign-in. The newest sign-in wins.
- Sign out: `codex mcp logout agent-services` removes the sign-in from this computer only. On the server it ends
  when the account signs in from the Claude Code plugin or another Codex, when the company admin ends it, or
  after 30 days unused (90 days after sign-in at the latest).
- Old local set-up: if `codex mcp list` shows agent-services as a local command or as disabled, an
  `[mcp_servers.agent-services]` entry in the user's `~/.codex/config.toml` hides the plugin's server (even when
  disabled). Ask the user to remove it (`codex mcp remove agent-services`), then sign in again.

## Trust the hooks

If this thread started without agent-services methods (no `<agent-method>` block in the context) while the
agent-services tools answer, the hooks are almost certainly untrusted. Tell the user at once, in one short
message: open Codex Desktop Settings -> Hooks (CLI: `/hooks`, then `t`), trust the agent-services hooks, then start
a new thread. Do not ask them to sign in again for this, and do not paste the methods from `lesson_lookup` as a
substitute without saying so.

Codex skips plugin hooks that the user has not reviewed and trusted, without any warning. Until they are trusted,
no methods arrive at session start and no spawn advice is given; the MCP tools below work as soon as the user is
signed in. Ask the user to trust the agent-services hooks: in Codex Desktop under Settings -> Hooks; in the CLI with
`/hooks`, then `t`. Every plugin update puts them back under review (they fail silently; `codex exec` shows only
"Failed"), so ask again after each update. Call `setup` with `info hooks` to show exactly what each hook sends. If trust is set by hand
in config.toml: Codex 0.167 shows a hook's current hash as two parts joined by "/"; only the first part is
accepted as the trusted hash.

## Tools

- `status`: whether the sign-in, the license and the company setting allow the service, and the methods choice.
- `lesson_lookup`: the methods for one work phase (plan, implement, test, review, deliver, checkpoint). `plan`
  returns the full plan phase; the text injected at session start is the subset that fits (it lacks one item,
  stop-loss), so calling `plan` after an injected start repeats most items.
- `router_advice`: for a `task_name` that starts with a task word, returns `advice` (a sentence naming the model and
  reasoning_effort; pass those to `spawn_agent` with `fork_turns` "none") and, for a known task word, `brief_rule`
  (copy it into the subagent's brief). There are no separate model fields; `advice` is null for an unknown word.
- `checkpoint_advice`: whether now is a good moment to compact the conversation.
- `setup`: read only; `methods preview` shows the session-start methods text (the subset described under
  `lesson_lookup`), `info hooks` the hooks.
- `setup_methods`: changes the stored methods choice (`methods on`, `methods off`, `methods suggest`,
  `methods accept`, `methods keep`). Call it only with the user's own answer; whether Codex shows an approval
  prompt depends on its approval settings.
- `setup_sharing`: Codex usage sharing (token counts per model per day, sent after each model request). It turns
  on only with Yes on the sign-in page (No turns it off); `sharing off` turns it off, `sharing not_now` leaves it
  as it is, `sharing preview` shows what is sent and kept. Call it only with the user's own answer; whether Codex
  shows an approval prompt depends on its approval settings.

Subagent advice covers both Codex subagent tool sets: the current one (hook tool name `collaborationspawn_agent`,
advice per `task_name`) and the deprecated `multi_agent` one (`spawn_agent`, advice once per turn).

When the server cannot be reached, the hooks fail open and Codex goes on unchanged; Codex waits for each hook, so a
slow server can add up to 2 seconds to a model request and up to 5 seconds to a prompt or a subagent start.
