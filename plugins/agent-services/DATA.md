# agent-services for Codex: what it sends, keeps and does

Ask Codex for "agent-services info data" (short) or "info data full" (all of it) to see this note, for "info hooks" to see
the hooks, and for "info log" to see the request log on this computer: each request as sent, with the codes, tokens
and your sign-in address blanked, and its answer (the last few seconds can be missing).

## In short

- The plugin runs on your computer, as one Node.js process that Codex starts for each conversation and each subagent.
  Codex gives it every prompt, tool call and tool result through hooks that you approve in `/hooks`; it reads them there.
- agent-services is a paid service and needs a sign-in. Signed out, the plugin sends nothing to it (except a sign-in
  you start); the check of your own MCP servers still runs (section 1). The guard against printed secrets, the backups before deletes, the override and undo then still work;
  everything else is off.
- Signed in, it sends small, fixed-format requests: counts, flags, ids, hashes, model names, the first word of a subagent's
  task name or description and the names of common developer programs that commands run; never your prompts, code, file
  contents, paths or tool output. There are two exceptions: the owner's goal push (section 1) and, only after you joined
  your company's brain here, lessons, decisions and ledger entries. Those go encrypted: people of your company can read
  them, our service cannot (section 7). The service answers and then discards requests, apart from the records in
  sections 2 and 7.
- To protect the service, it logs access and usage (IP address, account id, device id, timestamps and usage events)
  to detect misuse, extraction of content and reverse engineering, and keeps that log for up to 24 months (section 2).
- Codex and Claude Code on one computer share one seat and one device id; each keeps its own sign-in.
- How the service makes its advice is a business secret; its answers come back in a fixed format (section 5), each
  copied into the request log here.

## 1. What is sent, and when

Every request goes to one fixed address built into the plugin, sealed end to end (X25519 and AES-256-GCM) inside the TLS
connection; every answer must carry the service's Ed25519 signature or it is not used. The network edge in front of the
service sees your IP address, the time and the size of each request, not its content. The plugin calls no other address,
except GitHub for the version check and your own MCP servers for the MCP server check (both below).
This note does not cover what Codex itself sends to its model: the notes the plugin adds to a conversation become part of it.

**Every signed request** carries your account id, this computer's device id (`dev_` and 16 random hex digits), a time stamp,
a random nonce and a device signature.

**Signing in** ("agent-services login", in a form that Codex shows): your email address; then the one-time code, a hash of a
new random token, the device's public key, the device id, the harness (`codex`) and the terms version you accepted. When many
sign-ins were started from your network or overall, a browser check comes first; its token is sent with your email address
again. The model sees neither the address nor the code, unless you type them in the chat.

**Automatically, while signed in:**

| When | What is sent |
|---|---|
| Session start, and when the sign-in check is due | the plugin and contract versions |
| 7 days before sign-in expiry | a hash of the next token |
| Once per signed-in session | the update channel (stable or beta) and a support-address flag, to fetch the local engines' rule tables |
| Each subagent start (none at `routing off`) | the first word of its task name or description (at most 32 characters; the rest is never sent), its length, the subagent type, the requested model and effort, the harness, the dispatch number, a hashed project id (an HMAC of the project folder with a key kept only here), a random per-session id, the main session's model id, whether your latest message asked for a review or, at `routing strict`, contains the word override (decided here; the message is never sent); the models and efforts you allowed; whether every plan step is checked done, and how often the same failure came back, as a flag and a count |
| After each turn of the main conversation | counters only: context use, turns, tool calls, finished plan steps, commits, minutes, the per-session id; except at methods level `off`, also that turn's non-zero counts (reads, searches, web calls, the longest read run, the largest result sizes, refused calls, repeats of one failure, subagents started, the longest call in seconds). No tool name, input, output, path or text |
| The first shell call with a given command, once per command and session (not at methods level `off`) | the per-session id and the program's name, only if it is on the plugin's public list of common developer commands |
| The first prompt of a session, after a compaction, and when the work phase changes | the per-session id, the role `codex`, the work phase, the version pinned and the channel, to fetch the working methods; the key of the toolbox index |
| A `toolbox` or `lesson_lookup` tool call | the per-session id, the pack key or phase and, for some, a topic or event name and the pack version |
| A file change, or a prompt, when these facts changed this session | about the project's `agent-state.md` only: whether it exists, says `phase: running` and has a goal, its number of plan steps, and the methods level; never its text or path |
| At most once each per session: when a session is resumed, when a plan starts or gets a new step, and when the work has a user interface | the per-session id, the role, the work phase and the event's name: `resume`, `module_start` or `ui` (noticed on this computer; no text, path or file name) |
| Session start, and once a day, only after you chose to upload | the daily usage summary (below), one per day not yet uploaded |
| When you change the upload choice, and once before an unconfirmed upload | your choice as a consent record: purpose `usage_upload`, yes or no |
| Goal push (owner only) | the session id (not on status); start adds the project path, goal and done criteria, acknowledgment the claim id, progress its text and evidence, stop its typed flag |

The **daily usage summary** holds: the day and the plugin version; per model, token counts and cost (OpenAI models carry no
cost yet); per task type (a word from a fixed list), model and hashed project, a count; session counts; the savings
figures; the tokens the plugin itself added; and the day's time figures. It holds no prompt text, file contents, file paths
or session ids; "agent-services sharing preview" shows one upload exactly.

**Only when you ask for it:** the weekly-email and company-email switches, and for a company admin `members`,
`members add` and `members remove` (the member's email address, after a form).

**Not our service:** once a day, and when you ask for "agent-services update", `git ls-remote` reads the version tags of the
plugin's public repository on GitHub; it sends nothing about you. The plugin names a newer version and never installs one: you
do, with `codex plugin marketplace add floating-thoughts/agent-plugin-codex --ref v<version>` and `codex plugin add`, which contact
the same host. An install made without `--ref` is updated by Codex itself, which asks that host when it starts.
Mail (sign-in codes, weekly emails) goes through an email delivery service.

**Your own MCP servers (the MCP server check):** about 20 seconds after an interactive conversation starts, in the background and
also while signed out, the plugin runs `codex mcp list` in your home folder; Codex then asks your remote servers whether they want a
sign-in, as it does at its own start. The plugin itself sends each remote (http) server that is switched on in Codex one MCP
`initialize` request at its configured URL, with the headers and the token you configured for it (at most 10 seconds). It leaves out a
server that is switched off, waits for a sign-in, signs in through Codex, or needs an environment variable the plugin cannot see. For a
local (stdio) server it only looks whether the program exists. When you ask for "agent-services mcp check" it runs the same check at
once, includes the servers that wait for a sign-in, and starts each local server for at most 5 seconds with one `initialize` request. A
server named only in a project's own `.codex/config.toml` is not checked. Nothing of this goes to our service; the note the model gets
about a server that does not answer has header and environment values masked.

## 2. What the service keeps, and for how long

| What | Kept | For how long |
|---|---|---|
| Request log: time, route, status, error code, account id, device id, a token hash prefix, keyed hashes of IP addresses, the rate limit hit (IP addresses taken out), whether the request was sealed, latency | yes | 90 days (at most about 20 MiB plus one older copy) |
| Mail log: time, kind of mail, the recipient's address masked, whether it was sent | yes | 90 days (about 5 MiB plus one older copy) |
| Your account: email, company, plan, status, role | yes | while the account exists; a deleted account is signed out at once and erased 7 days later (the access and usage log below runs out on its own schedule) |
| Account links (sha256 of an earlier account id merged into yours, time, reason) | yes | while the account exists |
| Each sign-in: device id and public key, harness (`codex`), a token check value, plugin version, times | yes | while active, then 30 days |
| Sign-in code | a check value and the code encrypted with a server key | until used or replaced by the next code request |
| Sign-in IP addresses and lockout counts | keyed hashes only | from 1 hour to 30 days after use, deleted at the next sign-in activity after that (lockouts: 24 hours after the last count) |
| Anti-abuse records: failed signed requests and lockouts, per IP address (not hashed) and per account | yes | about 10 to 15 minutes |
| Daily usage summaries | as sent, one set per computer (a keyed hash of its install id) | 395 days; dropped after an account uploads nothing for 30 days |
| Subagent, checkpoint and run-limit requests | not kept; one count per day, account, route and outcome | while the account exists |
| Codex counts of plugin versions before 0.18 (requests and tokens per model and day, only while sharing was on) | yes | 395 days |
| Goal push timer | project path, goal, criteria, schedule, state, latest progress and evidence, pending claim, a hash of the starting session id | one row per owner account until replaced or erased |
| Served content delivered (working methods, rule tables, toolbox packs, kits): part of the access and usage log | account id, per-session id, role, device id, phase or pack key, item versions and ids, when; no text from you | 24 months after the delivery, also after the account is deleted |
| Weekly-email setting and sends; your methods channel | yes | while the account exists |
| Consent records (weekly email, company summary, savings record, terms, privacy policy, business-use and 18+ declaration) | yes, with your account id, never your email | current answer while the account exists; older answers 3 years; after an erase kept under a random id |
| Audit log of administrative actions (random ids, no email or IP address), chained by hashes | yes | 3 years |
| Audit and alert records (sign-ins, sign-outs, rotations, setting changes, limits hit; a masked email at most; IP addresses and email hashes are taken out of alerts before they are stored) | yes | audit 13 months, alerts 90 days |
| Backups of the database (everything above except the logs) | encrypted daily copies on and off the server (once the operator has set up the backup key) | 14 days on it, about 30 days off it |

**Access and usage log.** To protect the service, we log access and usage: IP address (keyed hash; in clear only in
the anti-abuse records), account id, device id, timestamps and usage events (such as which served content was
delivered). It is the request log, the anti-abuse records and the served-content record above. We use it only to keep
the service secure, detect and investigate misuse (scraping, account sharing, bulk extraction of content,
circumventing limits or technical measures, reverse engineering) and enforce the terms. Each part is kept as its row
says, at most 24 months, also after an account is deleted. A person, never an automated decision, decides any
suspension for suspected misuse.

## 3. What a company admin sees about you

Your company's view is set by our operator: **totals only** (the company's weekly savings estimate, seats, settings,
and its totals of sessions, helper agent runs and AI usage at list prices; nothing per member) or **each member**
(also each member's email address, device count and weekly savings estimate, never ranked). The admin never sees
your token counts, costs, task types, project ids, times of use, IP addresses, prompts or code. The plugin tells you
which view applies and when it changes; the setup tool's `company view` shows your own row exactly as the admin's board does.

`agent-services company` and `members` are for the company admin only (the company board, the email switch, the member list); anyone else gets one line saying so, after one sign-in check that asks the service for the role. The admin can add a member by email address within the paid seats and remove one (signed out everywhere; the account and its figures stay). The company can pause agent-services and set the savings record on or off for everyone; set on, nothing of yours is uploaded until you answer the upload question.

Codex has no commands of a plugin's own, so the model runs these words for you and reads their answers: the company board and
the member list (email addresses), the company brain's members and waiting devices with their safety codes, and the ledger's
status and check. They are then in the conversation and its saved transcript, and go to OpenAI like the rest of it. The
recovery key itself is never shown: its last characters and, for a recovery, the path of the sheet are asked in a form. The
answer of the setup names the place where the sheet was saved and your organisation code, so the model sees those two.

## 4. What stays on this computer

None of this is sent, except as listed in sections 1 and 7.

| Where | What |
|---|---|
| `~/.agent-services/codex/store/` | the sign-in in plain text (token, next token during a rotation, device key; any program running as you can read it), account id and plan; after a wrong sign-in code, your email address and the time, until you are signed in; your choices and switches; the last copy of the two served reliability tables (deleted at sign-out); the key for the project hash; counters and cached savings figures; session ids and times; the last 20 sign-outs |
| `~/.agent-services/services/device.json` | this computer's device id, shared with the Claude Code plugin (not a sign-in on its own) |
| `~/.agent-services/codex/services/` | `outbox/<day>-<session>.jsonl`, the request log: each request as sent (codes, tokens and email addresses of a sign-in or a member blanked) and its answer, 90 days; small state files, among them per-day usage figures |
| `~/.agent-services/codex/methods.md` and its sibling files, and one marked line in `~/.codex/AGENTS.md` that points to it | only at `methods on` |
| `~/.agent-services/codex/kits/<key>/<version>/` | the files of a toolbox pack, saved only when the model calls `toolbox` with `files` true, each checked against its SHA-256. The plugin never runs them |
| `~/.agent-services/backups/` | shared with the Claude Code plugin, also while signed out: a copy of what a shell command is about to delete or overwrite, with its path, time, size and file count in `index.json`. On another Windows drive the copy can go in `<drive>:/.agent-services-backups/`. Copies of unchanged git-tracked files expire after 5 days; other copies stay until removed with the undo tool. A path over 1 GB, and a copy that is not finished in about 8 seconds, makes the plugin refuse the command once; sent again unchanged within ten minutes, it runs without a copy. Only an overwrite of 1 MB or less runs at once, with a note that no copy was made |
| `.agent/` in a project | the plugin's records: tasks, background jobs, test runs, refusals (hashed, without the command), `handover.md` (rewritten at every turn end and before a compaction), `lessons.md`, `pending.md`, reports and delivery drafts |
| `agent-state.md` and the decisions file in a project | the plan and the decisions, read; written only by the `task_state` tool |
| `refs/agent-services/snap/<id>` in a project's git repository | snapshots of the working tree, labelled by the prompt's first 60 characters with secrets masked; the newest 50 are kept; a normal push does not send them |
| a named pipe, or a socket in the temporary folder, named after the session id | subagents' processes reach the main conversation's process there; no network |

The working methods, the rule tables and the toolbox index are held in memory for the session and reach the model as hook
context; Codex then keeps them in its own session file like every other message. A file with them is written only at
`methods on`.

The plugin also reads Codex's session files (`~/.codex/sessions`): this conversation's for how calls and turns ended, for
the context use and your quota, and, after a compaction, for your own earlier messages; those of
ended subagents and of past days for token counts. A password or key it finds in your prompt cannot be hidden from the model in Codex; it warns you and the model.

**What the hooks do not see:** Codex runs no hook for a line that is typed into a program already open (its `write_stdin` tool: an
interactive shell or a REPL). Such a line is not guarded, and nothing is backed up before it. The command that opened the program is.

It can start a turn in this conversation, through Codex's own queue: when a background command or a subagent ended while
Codex was idle, when a usage limit was lifted, after a checkpoint, and for a goal push. This uses your quota. It never
writes to another conversation, and it never approves a call for you.

**Your sign-in is stored unencrypted.** Anyone using your account on this computer, and any software under it, can read the
token and device key, and a copy works as your sign-in until the token is replaced or you sign out. "agent-services logout"
ends the sign-in on the service and deletes the token; do that on a shared or retired computer.

Plugin versions before 0.18 signed in through Codex and kept session records in
`~/.codex/plugins/data/agent-services-agent-plugin-codex/`. This version uses neither; you can delete that folder. The old
sign-in ends after 30 days unused, or at once when you sign in with this version and your account has no seat left.

## 5. What comes back

Each answer has a fixed shape: the sign-in check (accepted, plan, routes, your company's settings and view);
subagent routing (route, pass or deny, model and effort, reason code, hint, short rules, a routing line and, when
asked, the routing table as text); checkpoint timing and turn advice (short lines labelled
`agent-services suggestion`); run limits for a command head; the planning-gate verdict; the working methods and
just-in-time items (text, each checked against its SHA-256 and cleaned of invisible characters); toolbox packs;
savings, report and activity figures; the company summary for admins; the rule tables with the support address (only
for a signed-in account with an active license; held in memory, shown by "agent-services help"); and switches.
Served content (methods, rule tables, toolbox packs and kits) carries a copyright notice (Copyright Yi Zhang, all rights
reserved), is confidential and is licensed for internal use only under the terms. The request log keeps each item's id and
SHA-256 but not its text.

## 6. What you can turn off

Ask Codex for these words; what only you may decide opens a form.

| To stop | Ask for |
|---|---|
| everything sent to the service, and every engine that needs the served tables | "agent-services logout" |
| the upload of the daily usage summary and the weekly email | "agent-services sharing off" (the email alone: "sharing mail off") |
| the working methods, the turn advice and the planning gate | "agent-services methods off" |
| subagent routing | "agent-services routing off" (back: "routing suggest", the default, or "routing strict") |
| automatic methods approval | "agent-services methods auto off" (off by default) |
| all hooks, the guards and backups included | switch them off in `/hooks` |
| everything on this computer | "agent-services remove", then `codex plugin remove agent-services@agent-plugin-codex` and `codex plugin marketplace remove agent-plugin-codex` |

"agent-services remove" signs out, takes its line out of `AGENTS.md` and deletes `~/.agent-services/codex`. It leaves the device
id and the backups, which the Claude Code plugin shares, your projects' `.agent` folders and git snapshots, and what the
service keeps for your account.

## 7. The company brain, the ledger and company kits

Off until your company set them up and you agreed to "brain setup" on this computer. They stop after "brain leave" or
"logout". All texts below are encrypted on this computer before they are sent. Our service holds no key that opens them.

**What goes to your company, and who can read it**

| What | When | Who can read it |
|---|---|---|
| A lesson recorded with grade E2 or E3: its text, grade, time and a keyed hash of the project folder | when it is recorded, at most 20 a day together with decisions | admins and curators of the company brain |
| A decision recorded with `share`: the same, without a grade | the same | the same |
| Ledger entries: every decision; each side effect recorded (key, kind, state, request); each delivery (summary, file paths); each refusal by the plugin's rules (rule, tool, a hash of the input, never the command); changes of the member list; session and subagent ids and times | at the end of a turn, and after 50 entries or 15 minutes | the company's admins and auditors |
| A published version of the brain | when an admin runs "brain publish" | every member of that brain |

Your own entries stay open to you, and the person with the recovery sheet of your company can open them. The admin's
view described in section 3 comes on top of that. Secrets in a known format are hidden in every one of them. Lessons and
shared decisions also lose phone numbers and email addresses, local IP addresses, paths in your home folder and the terms your company
listed; an entry where one is still found afterwards is not sent.

**What our service sees:** your company's id, account and device ids, public keys and roles, random ids, the kind, version,
rounded size and time of each encrypted object, checkpoint hashes and entry numbers, and your IP address as for every
request. With "brain storage own" the encrypted objects go to your company's folder instead, and the ledger gets no
receipts from the service.

**How long it keeps them:** ledger entries, lessons, checkpoints and their receipts 395 days, the newest 10 versions of the
brain (your company can change both), a device that waits for approval 14 days, the member list and the encrypted keys while
your company uses the brain. When your account is erased, your ledger entries stay with the company; your inbox items go.

**Company kits**, only if your company bought one: know-how that our operator writes for your company, so the operator knows its
text. It is sealed to your company's admins; "kit accept" puts it into the company brain, where every member can read it. The
service is told that a kit version was accepted or exported, with a hash. A kit not accepted within 30 days is deleted. For 30
days after your company's license ends, an admin can still write the brain and the kits as plain files with "kit export".

**What stays on this computer**

| Where | What |
|---|---|
| `~/.agent-services/codex/sealed/` | your key to the brain and ledger, separate from the one of Claude Code. Windows (DPAPI) or the macOS Keychain protects it for your user. Linux has no key store the plugin can use: the file is plain, in a folder closed to other users. A program running as you can use the key on every system. "brain leave" keeps it; "remove" deletes it |
| `.agent/ledger/` in a project | the ledger entries as plain text |
| `~/.agent-services/codex/brain-work/` | for an admin or curator: the lessons that wait, opened, and the review files, as plain text |
| your Documents folder | the recovery sheet, plain text, written once at the setup: print it or put it in a password manager, then delete it; and ledger exports, plain text |

The brain itself is opened in memory. The model sees a company pack when it opens one, and Codex keeps that in its session file.
