# agent-services for Codex

Working methods for the phase your work is in, a fitting model for each subagent, guards against leaked secrets and lost
files, task records that survive a compaction, and undo. It needs an agent-services account and **Node.js 18 or newer**
on your PATH ([nodejs.org](https://nodejs.org)). What it sends, keeps and stores:
[DATA.md](plugins/agent-services/DATA.md). Licence: [LICENSE](plugins/agent-services/LICENSE).

## Install

```
codex plugin marketplace add floating-thoughts/agent-plugin-codex --ref v0.20.0
codex plugin add agent-services@agent-plugin-codex
```

Keep the `--ref`: it fixes the install to this version. Without it Codex installs every new version by itself when it starts,
and each one switches the protection off until you trust the hooks again.

1. Start a new Codex session in a terminal and type `/hooks`. Read the list and approve the agent-services hooks: Codex runs
   none of them before that, so the guards and backups are off until then. **Then start a new conversation**: the open one
   stays without them.
2. Ask "sign in to agent-services". A form asks for your email address, then for the code mailed to you. Type the code
   in the form, never in the chat.
3. Ask "agent-services status".

`codex exec` shows no forms: sign in once in an interactive session, and it uses that sign-in.

**One gap Codex leaves:** it runs no hook for a line typed into a shell or another interactive program that is already open
(`write_stdin`). Such a line is not guarded, and nothing is backed up before it.

About 20 seconds after a conversation starts, also while signed out, the plugin checks whether your own MCP servers answer: each remote
one that is switched on gets one request with the headers you configured ([DATA.md](plugins/agent-services/DATA.md), section 1).

**How it was tested:** the features of 0.18.0 ran in real Codex sessions (Windows) with a Claude Opus model at the wheel, not with the
GPT models Codex uses by default. What a model does with a suggestion can differ; the guards and backups do not depend on it.
0.19.0 adds fixes, checked with automated tests. 0.20.0 adds one short suggestion to each message you send (keep going until only things that need you are left), checked with automated tests.

If Codex says "agent-services is off", Node.js is missing, too old or not on the PATH: install it and restart Codex.

## Update

The plugin tells you once when a new version is out, and says so when it fixes a security problem. You install it, in a terminal:

```
codex plugin marketplace remove agent-plugin-codex
codex plugin marketplace add floating-thoughts/agent-plugin-codex --ref v0.20.0
codex plugin add agent-services@agent-plugin-codex
```

"agent-services update" looks for a new version and gives you these commands with it.

**After every update the protection is off** until you open `/hooks`, trust the hooks of agent-services again and start a new
conversation: Codex runs no hook of a plugin that changed, also in conversations that are open. "agent-services status" says
whether its hooks run.

**Installed without `--ref`?** Every install of version 0.17.0 or older was. The same three commands fix it to this version.

**From version 0.17.0 or older:** the plugin now runs on your computer instead of over a remote connection, so it needs
Node.js, a new approval of its hooks and one new sign-in (step 2 above). The new sign-in replaces the old one. The old
version's session records under `~/.codex/plugins/data/agent-services-agent-plugin-codex/` are not used any more; you can
delete that folder.

## One seat

Codex and Claude Code on one computer share one seat; each keeps its own sign-in. A sign-in on another computer takes
the seat there.

## Remove

Ask "remove agent-services" and confirm: it signs out and deletes `~/.agent-services/codex`. Then, in a terminal:

```
codex plugin remove agent-services@agent-plugin-codex
codex plugin marketplace remove agent-plugin-codex
```

Codex keeps the approval of the hooks in `~/.codex/config.toml` (entries `[hooks.state."agent-services@agent-plugin-codex:..."]`).
They do nothing without the plugin; delete them there if you like.

Copies of deleted files in `~/.agent-services/backups` and the `.agent` folders of your projects stay; delete them yourself
if you do not need them.
