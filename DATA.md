# agent-services for Codex: what it sends, keeps and does

This note ships with the agent-services plugin for OpenAI Codex. The Claude Code plugin has its own note; this one
covers only the Codex path.

## In short

- Codex connects directly to the remote MCP server at `https://<service host>/mcp`. Five remote hook definitions
  call three tools there. Packages with local command hooks also run scripts on your computer. Local scripts can queue a visible follow-up in the same Codex thread. Each follow-up can use quota and the usual model and remote hooks. See section 4 for runtimes and files and `/hooks` for your installed definitions.
- **How it is protected in transit.** Codex traffic is protected by standard TLS (HTTPS) through Cloudflare, our
  network provider. It is not protected by the end-to-end encryption and the answer signatures the Claude Code
  plugin uses, because Codex cannot speak them. Cloudflare can therefore see the Codex requests (including the sign-in
  email address, the sign-in code and the access tokens) and the working-methods text the service sends to Codex
  users. The Claude Code path keeps its end-to-end encryption and signatures unchanged.
- Remote tools need a sign-in. An invalid or missing token normally gets HTTP 401. Remote hooks fail open on a
  connection or sign-in failure. Trusted local checks can still run. Codex waits for synchronous hooks.
  A slow or unreachable service can add
  up to 2 seconds to a model request and up to 5 seconds to a session start, a prompt or a subagent start.
  The local goal push prompt hook has an 8-second timeout.
- The plugin's remote hook templates omit prompts, code and subagent briefs. This note does not cover what
  Codex itself sends to its model. The remote hooks send a fixed event name, the task name of a subagent (v2)
  or the turn id (v1), and, after each model request (Codex 0.167 or later), the model name, request status
  and token counts. Codex adds its thread id to each call. The service keeps it only as a hash.
- The sign-in page can use Cloudflare Turnstile, a bot check with no puzzle in most cases, before it mails a sign-in
  code. Turnstile runs in your browser and Cloudflare processes browser and device signals for it; the service keeps
  none of them. To slow down code guessing, the service also counts sign-in attempts per IP address, IP range,
  email address and a keyed hash of your browser's User-Agent and language headers with the IP range; it keeps these
  counts only as keyed hashes and only for 24 hours.
- The service keeps your account, your sign-ins, counts, ids and versions, and IP addresses (in its request log
  only as keyed hashes). For owner goal push, it also keeps the confirmed goal, done criteria, project path and the
  latest progress and evidence. It stores the starting thread id in the timer row only as a hash keyed by a fixed
  service prefix. The token counts are kept, as daily sums per model, only if
  you turn on Codex usage sharing (Yes on the sign-in page; neither answer is preselected); otherwise they are discarded unread. The
  details are below.
- How the service makes its advice is a business secret and is not published. Its answers come back in a fixed
  format, listed in section 5.

## 1. What each request sends, and when

Every request goes over HTTPS through Cloudflare to our server and carries what any HTTPS request carries (your IP
address as Cloudflare and our server see it, and the headers Codex sends). Every request to `/mcp` carries your
access token.

| When | Request | What it sends |
|---|---|---|
| You run `codex mcp login agent-services` (or Codex asks you to sign in) | `GET /.well-known/oauth-protected-resource/mcp`, `GET /.well-known/oauth-authorization-server` | nothing beyond the request itself |
| The same, in your browser | `GET /oauth/authorize` | the Codex client id, the loopback address Codex listens on (`http://127.0.0.1:<port>/...`), a PKCE code challenge, a random state value, the `/mcp` address and the scope Codex asks for |
| You open the sign-in page while the bot check is on | your browser loads Cloudflare Turnstile from `challenges.cloudflare.com` | Turnstile runs in your browser and sends Cloudflare signals about the browser and the device (such as your IP address, the browser's headers and how the page is used) to decide whether a person is signing in; we receive only its pass or fail token. No cookie of ours; no Google service |
| You enter your email on the sign-in page | `POST /oauth/authorize` (step email) | the same values, your email address and, while the bot check is on, the Turnstile token (our server sends that token with our Turnstile key to Cloudflare to check it, nothing else); the service mails a sign-in code to it |
| You enter the code and press "Allow" | `POST /oauth/authorize` (step code) | the same values, your email address, the code, when terms are shown the terms version you accepted, and your answer, Yes or No, to "Upload my Codex usage counts?"; your browser is then sent back to Codex on your own computer with a one-time authorization code |
| Codex finishes the sign-in | `POST /oauth/token` | the client id, the authorization code, the PKCE verifier, the loopback address and the `/mcp` address |
| About once an hour while Codex uses the service | `POST /oauth/token` (refresh) | the client id and the refresh token |
| You sign out in Codex | nothing: `codex mcp logout` (checked on Codex 0.167) removes the tokens from your computer and sends no request; the service offers `POST /oauth/revoke` should a later Codex use it | (if sent) the client id and a token |
| Each Codex start | `/mcp` `initialize` and `tools/list` | protocol version and client name and version, as Codex sends them |
| Each new session and each prompt you send (hooks SessionStart and UserPromptSubmit) | `/mcp` tool `hook_session` | the word `SessionStart` or `UserPromptSubmit`, and the thread id Codex adds. Never the prompt |
| Each subagent start attempt (PreToolUse) | `/mcp` tool `hook_spawn` | v2 `collaborationspawn_agent` sends the task name, v1 `spawn_agent` sends the turn id. Codex adds the thread id. The server accepts task names of up to 64 lowercase letters, digits and underscores. Keep private information out of names. |
| After each model request (PostModelRequest, Codex 0.167 or later) | `/mcp` tool `hook_usage` | The model name, request status, token usage object and thread id. No prompt or answer. The hook sends these even with sharing off. The service discards unshared counts and never logs the payload. |
| When the model calls a listed tool | `/mcp` tools `router_advice`, `lesson_lookup`, `checkpoint_advice`, `status`, `setup`, `setup_methods`, `setup_sharing` | Depending on the tool, a task name, phase and role, context-use percentage, work event and counts of turns, tool calls, finished to-dos, commits and minutes, or a setup word with a confirmation flag and model and effort choices. Status takes no arguments. Codex can add thread metadata. |
| When the model asks for a toolbox index or pack | `/mcp` tool `toolbox` | A pack key (or `index`) and, for `branched-problems`, an optional topic. Codex can add a thread id. No file path, prompt or file contents are needed. |
| When the owner starts or checks an overnight timer or the agent records progress | `/mcp` tools `push_start`, `push_status`, `push_progress` | Start sends the absolute project path and confirmed goal and done criteria. Progress sends a short summary and can include a completion flag and evidence. Start and progress use the thread id Codex adds. Status takes no arguments. |
| When a trusted local hook checks or queues a goal push, or the owner types `stop pushing` | `/mcp` tools `push_status`, `push_due`, `push_ack`, `push_stop` | The hook uses the loaded thread's authenticated MCP client. The due check sends only the thread id. Acknowledgment sends the thread id and claim ID. Stop sends the thread id and a typed flag derived from local input after status confirms the timer is active. |

`setup_methods` and `setup_sharing` change a stored setting, so the model is told to call them only with your own
answer; whether Codex shows an approval prompt first depends on its approval settings. The listed goal push tools
are owner-only. `push_status` is read-only.

## 2. What the service keeps, and for how long

| What | Kept | For how long |
|---|---|---|
| Request log: time, path (never the query or the body), status, error code, account id, a sign-in id, keyed hashes of IP addresses, the rate limit hit (IP addresses taken out), latency | yes | 90 days (also capped by size) |
| Your account: email, company, plan, status, role | yes | while the account exists; a deleted account is erased for good 7 days later |
| Each Codex sign-in: a random id `codex_<16 hex>`, harness `codex`, status and times; no device key | yes | while the sign-in is active, then 30 days after it ended |
| Sign-in codes, rate limits and lockouts | as for the Claude Code plugin: check values, keyed hashes of IP addresses, IP ranges and of a light fingerprint of the sign-in page's browser (User-Agent, Accept-Language, IP range; no cookie), clear IPs only in short-lived anti-abuse records | see the Claude Code plugin's data note |
| Authorization codes | only a sha256 of each, with the loopback address and the PKCE challenge | used once within 60 seconds; the retention pass deletes the row a day after it expired |
| Access and refresh tokens | only a sha256 of each, with times and how they follow each other | access tokens are valid 1 hour, refresh tokens until the sign-in ends; the retention pass deletes an access token row a day after it expired, and every token row a day after it was revoked or its sign-in ended |
| Methods and auto choices, the accepted checksum and up to five prior checksums, rollback version, account routing and model limits | yes | while the account exists |
| Delivery records for methods and toolbox packs | account, time, hashed session reference, item ids, versions, phase or pack key and topic, without the delivered text. If the thread id is absent, the hash uses the device id and UTC day. Company wording records identify the company and content version. | 730 days |
| Codex usage counts collected while sharing is on | Request counts and sums of input, cached input, output and reasoning tokens per account, UTC day and model. Names are limited to 64 characters. Up to 15 named models plus an overflow group per day. | 395 days by default. Turning sharing off stops new storage. Previously stored rows remain until expiry or deletion. |
| Subagent advice and spawn decisions | not the request; one count per day, account and outcome (advised, followed, allowed) | while the account exists |
| Thread state (delivered method ids, preview checksums, task names or turn ids already advised) | in memory only, under a hash of the thread id | up to 2 hours per entry, or until the server restarts |
| Owner goal push | One timer row per account with project path, goal, done criteria, latest progress and completion evidence, active state and timing, and a hash of the starting thread id keyed by a fixed service prefix. A pending wake includes its prompt, claim ID and lease expiry. A wake is delivered only to the thread that started the push. | The row stays until replaced or the account is erased. Acknowledging or stopping clears the pending wake. |
| Consent records, audit and alert records, backups | as for the Claude Code plugin | see the Claude Code plugin's data note |

The service checks the sharing choice at most a minute apart during use and checks again when it saves the
counts, normally every minute. Withdrawing through `sharing off` also clears pending counts in that process.

Sign-in alerts: the same sign-in mails as for the Claude Code plugin apply. The service alerts its operator when an
authorization code is used twice, or a refresh token is used again more than 30 seconds after its first use (a sign
that it was copied); that sign-in is then ended and Codex asks you to sign in again.

By default an account has one seat, shared by the Claude Code plugin and Codex. The newest sign-in wins:
signing in from Codex ends the account's Claude Code plugin session, and signing in from the Claude Code plugin ends
the account's Codex sign-in. A Codex sign-in counts only once Codex has finished it (the authorization code was
exchanged); a sign-in page you leave unfinished ends nothing.

## 3. What a company admin sees

The same as for the Claude Code plugin (see its data note, section 3), plus a Codex part in the weekly company
summary email. It holds company totals for the week, never a figure for one person, from the members who turned on
Codex usage sharing: the number of model requests and the tokens per model, an estimated cost at OpenAI's public list
prices (a model without a public price is shown in tokens only), and how many times subagent advice was given and
followed. It claims no saving for Codex, and Codex use adds nothing to the savings figures. The Codex part is left
out of the email, company board and admin status when fewer than **four** eligible members shared Codex usage
and had recorded use that week. This protects the other three even if a reader subtracts their own counts.
Only members present throughout the reported week count. While the company's savings record is off, the Codex part is
empty too. The company can pause agent-services for everyone; while it is
paused, Codex gets no methods and no advice, and the token counts are discarded.

## 4. Files on your computer

Check `/hooks` for the scripts in your version. When trusted and enabled, local command hooks run
Node directly or Windows PowerShell (with `local/as.cmd` as a fallback) on Windows, or `local/as.sh` with JavaScript in macOS
osascript or Linux Node when available. The scripts read event JSON from Codex. It can contain your prompt, tool arguments, commands,
results, working folder, session and tool ids, and the final answer. They inspect events locally to check
tool calls, track unfinished commands and subagents, and check plan progress. They may deny a tool call or
ask Codex to continue before stopping. They cannot grant permissions. On error or missing runtime they
give no decision. Local scripts do not forward files or state to agent-services.

| Local location | What the scripts read or write |
|---|---|
| Plugin data directory (`PLUGIN_DATA/local/v1/<sha256 of session id>.json`) | Session state, with a short-lived lock and temporary file for replacement. It records ids, tool names, times, counters, wake settings, open IDs, outstanding event ID and time, numeric token counts, quota percentages and reset times, up to 12 shell digests per actor for sequence checks, up to 100 timestamped hook names and outcomes, recent check outcomes and up to 50 linked local refusals with fixed reasons. No prompts, command text, output or file contents. Old session state is cleaned up after seven days. |
| Project `agent-state.md` | The monitor reads steps changed in this session. Project task operations can update the plan and record the current Git commit ID at plan start. |
| Project `.agent/` | Where supported, project operations read or write task state, jobs, evidence, handover and lock and preview records (`task-state.json`, `jobs.json`, `evidence.json`, `handover.md`, `codex-project.lock`, `codex-preview-*.json`). These can contain project details such as task titles and relative paths. |
| Local Git repository and working files | Where snapshot support is installed, local snapshots can retain file contents in Git. A preview reads affected files. Restoring writes working files and needs your separate confirmation after preview. |

Local hooks read up to the final MiB of the session transcript for token and quota counters and short user rules
after compaction. Selected rules return to Codex in context and never enter plugin records.
The skill presents local status alongside the separate service response.

Automatic follow-ups default on while monitoring is enabled. The asynchronous Stop hook runs
for up to two hours using Node or, on Windows without Node, PowerShell. Plain sh cannot
provide automatic follow-ups. The observer checks its host process and a local receipt with
a random owner ID, open call IDs and outcome flags. It can read the last MiB of the local
transcript for a matching command completion. A successful or failed command,
direct child return or requested timer can trigger one visible message through the local Codex CLI
and app-server. The message contains an event ID, timestamp, event category and fixed guidance.
It contains no command, result or file data. The CLI receives the thread ID. Normal model processing,
permissions, remote hooks and Codex history apply. No permission is granted and no service is installed.
There can be one outstanding message per thread and at most three per user request, with increasing
delays. If no server answers, a local note is shown at the next prompt. A server or user action can
race queueing. Input already queued may appear later. The prompt hook advises ignoring stale events.
Pending input becomes stale after five minutes. The caller verified round-four delivery on
Windows CLI 0.170.0. The new runtime ports and other clients still need live checks.

The owner goal push hook checks at session start and every 10 minutes for up to 24 hours. It needs Node and a
loaded, persistent interactive thread in the local Codex app server. A due wake can queue the server's message only in the thread that started the push,
including the saved goal, done criteria, progress, project path and any completion evidence. The goal push hook
keeps an outstanding acknowledgment in memory and uses the thread's MCP connection through the local app-server
proxy. Codex holds the OAuth credentials and can retain the queued message in its history. The non-interactive
`codex exec` path does not poll.

Project files and snapshots have their own lifetime. The seven-day session cleanup does not delete them.
Codex itself also keeps the following.

| Where | What |
|---|---|
| Codex's plugin folder (`~/.codex/plugins/cache/...`) | The manifest, MCP configuration, hook definitions, bundled local scripts where present, skill, this note and licence |
| Codex's credential store | the access and refresh tokens from the sign-in, kept and removed by Codex (`codex mcp logout agent-services`) |
| `~/.codex/config.toml` | the plugin's enabled state and whether you trusted its hooks, written by Codex |
| A temporary folder | Codex may write a long answer there. Each automatic plan page is capped at 8,000 characters. Manual previews and lessons can be longer. |

## 5. What comes back

- `hook_session` adds plan suggestions in up to two pages of at most 8,000 characters each. The first arrives
  on session start or the first successful prompt, the remainder on the next prompt. Further calls normally
  return nothing until the two-hour memory expires or the server restarts. `lesson_lookup` returns a whole
  phase on request. `setup` with `methods preview` shows both pages together and, where the approved text can
  still be matched, identifies changed items. When Codex supplies a thread id, approval requires a matching
  preview in that thread within two hours. After a server restart, preview again.
- `hook_usage`: always an empty answer, at once (Codex waits for it before the next model request).
- `hook_spawn`: for the first spawn of a recognized task name (v2) or of a turn (v1), a refusal whose reason names the model and
  reasoning effort to use; the repeat goes through. Otherwise an empty answer (no decision: Codex applies its own
  rules).
- `toolbox` returns the available index or pack text, including personal packs only when entitled. It installs
  no helper files.
- `status` can return your email, plan, active sign-in count, limit and expiry, recent ended sign-ins, licence and company settings,
  methods approval, model suggestions and subscriber support address to Codex. With effective sharing and
  access, it shows your own stored usage, up to 16 leading models and estimated list-price cost for priced
  models. Company admins can also see eligible company totals. No other member's individual figures are returned.
- Other listed tools return JSON (a lesson text, checkpoint timing, the methods text or your
  choice), or an error code such as `org_paused`, `license_inactive`, `no_license` or `rate_limited`.
  `router_advice` returns `advice`, a sentence naming the model and reasoning effort (to be passed to `spawn_agent`
  with `fork_turns` "none"), or null for an unknown task word, and for a known task word `brief_rule`, a short served
  rule the model copies into the subagent's brief; there are no separate model fields.

## 6. What you can turn off

- Working methods: `setup_methods` with `methods off` (back with `methods on` or `methods suggest`; `methods accept`
  records the current plan checksum, confirmed `methods keep` retains the approved version and stops auto). `methods auto on` opts into approving
  future stable plans at delivery after a current approval. `methods auto off` stops this. `methods revert`
  selects the previous available approval and turns auto off. Accept stable again to clear the rollback.
  Type `monitor off` or `monitor on` separately for the local monitor. Turning it off also stops new automatic follow-ups. Type `wake off` or `wake on` separately to change only follow-ups.
- Codex usage sharing is off unless you answer Yes to "Upload your Codex usage counts?" on the sign-in page; No turns
  it off. To change it later, sign in again (`codex mcp logout agent-services`, then `codex mcp login agent-services`)
  and answer again. With the default one-seat limit the new sign-in ends the previous session. Your answer
  counts once you enter the right code, even if Codex then does not finish the sign-in.
  To turn it off, ask Codex to call `setup_sharing` with `sharing off`; `sharing not_now` leaves it as it is;
  `sharing preview` shows what is sent and kept.
  Your company admin can turn it off for everyone by turning the savings record off. There is no backfill: counts
  start when sharing is on, and only Codex 0.167 or later sends them.
- Use `setup_methods` with `routing off` or `routing suggest`. The remote hook still sends the same fields.
  `models set` and `models clear` change account limits. A `models use` pick is in memory under a hashed
  thread key for at most two hours or until restart. `models use off` clears it.
- Codex skips untrusted hooks. After updates check for changes in Desktop Settings → Hooks or CLI `/hooks`.
  Choose which hooks to trust and start a fresh thread. Signed-in MCP tools remain separate.
- Sign out: `codex mcp logout agent-services` removes the sign-in from this computer only. On our server it ends
  when you sign in from the Claude Code plugin or another Codex (one seat: the newest sign-in wins), when your
  company admin or we end it, or after 30 days unused (90 days after sign-in at the latest).
- To remove, sign out and uninstall the plugin in `/plugins`. Check section 4 for local files that may remain.
  Uninstalling does not erase your server account or remove project records and snapshots.
