# Codex local hooks

On Windows the session shell looks up node.exe on PATH and invokes it directly, skipping cmd.exe. If Node is unavailable or fails before reading stdin, Windows PowerShell 5.1 tries
`as.ps1 hook` in the same process when script policy permits. Otherwise the existing `as.cmd`
launcher checks PATH for Node without reading stdin, then
falls back to Windows PowerShell 5.1 and the .NET Framework JSON serializer if necessary.
On POSIX, Codex runs `sh as.sh hook`.
Each process reads one UTF-8 event (up to 1 MiB) and prints one JSON object.
The synchronous entries and the two recording hooks have a five-second timeout. Codex clamps Interrupt and SessionEnd to three seconds.
Both implementations read and write the same session files.
The shell launcher uses Node when it is on PATH, else JXA on macOS. Missing runtimes return `{}`.

## Secret screen

A Bash PreToolUse first goes through `js/envguard.cjs`, the same secret screen as the Claude Code plugin, generated
from its source (do not edit it by hand). It refuses reads of secret files (.env files, private keys, the agent
secrets folder), environment dumps and same-line plants of shell startup files. Under Node the entry loads it in
the same process; Windows PowerShell runs it with node.exe from PATH (three-second limit). The command is parsed as
PowerShell on Windows and as POSIX shell elsewhere. It fails closed: an error, a passed deadline, a non-text command
or a Node child that fails, times out or prints anything else is a refusal that asks for a simpler command. The
refusal stands whatever the other modules answer, also under `override plugin` or `override on`. Without Node 18 or
later (JXA, Windows PowerShell without node.exe) the regex rules in `guards.json` check the call alone, and an error
in those rules is a refusal for Bash. The rules stay a second layer behind the screen in every runtime.
The [hook guide](https://developers.openai.com/codex/hooks) documents plugin environment variables.
The [0.170.0 runner](https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/hooks/src/engine/command_runner.rs#L417-L475)
runs the line in the session's shell, normally Windows PowerShell, so `commandWindows` must be valid there.
PostToolUse and SubagentStart record asynchronously. Stop has a separate asynchronous observer.

Use the installed command shown in project sessions. On Windows the model runs
`powershell -NoProfile -ExecutionPolicy Bypass -File '<absolute path>\local\as.ps1' op status`.
In sh it runs `sh '<absolute path>/local/as.sh' op status`. Neither needs plugin environment variables.
The [0.170.0 store](https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/core-plugins/src/store.rs#L80-L116)
maps `plugins/cache/<market>/<name>/<version>` to `plugins/data/<name>-<market>`.
Hooks use `PLUGIN_DATA/local/v1/<sha256(session_id)>.json` and a short exclusive lock. SessionStart
prunes records after seven days. Ops read the newest matching folder record without locking or pruning it.
Project writes use `.agent/codex-project.lock`. Errors return `ok:false`, a reason and exit 1.

`op status` reports open work, check results, numeric usage and observed dispatches.
It includes parent turn timing and up to ten shell or child IDs open for ten minutes.
`op check` reads module headers and guard rules and reports the last recorded event time.
Review current hook trust in the host. `op log [YYYY-MM-DD]` selects a UTC day from the
last 100 local hook outcomes. Remote calls are outside that log.
`shell_ms` and `child_ms` sum completed intervals between matching hook events. Overlaps
count twice. These times include collection delays and cannot measure time saved. `op jobs [all]` reads the project ledger.
`op audit` verifies the retained refusal chain. The user types `monitor off`, `monitor on`, `override on`
or `override off` as a separate prompt. The hook applies the setting and the corresponding op confirms
it. `override plugin` affects only this turn. These switches never grant permissions.

[Compact callbacks in 0.170.0](https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/hooks/src/events/compact.rs#L206-L291)
have no model-context field. PreCompact writes an ID-only handover for open project work. PostCompact
marks recall due. The next SessionStart, UserPromptSubmit or allowed PreToolUse reads a bounded local
transcript tail and returns selected user rules in context. No rule text is persisted. A compact
SessionStart also works independently. PermissionRequest has no matching resolution event and would
add no reliable completion signal. The plugin never grants approval.

The monitor compares the nearest agent-state.md to the session's initial fingerprint.
It stops searching at a .git boundary or after nine folders. Only the parent reads plan steps.
Each successful spawn counts once for the caller. V1 supplies a child ID. V2 supplies only a
task name. The monitor pairs v2 events in arrival order or uses a recent unmatched start
when the name arrives within ten seconds. Concurrent v2 attribution is approximate.
Pending spawns expire after ten minutes. The last 32 child closures suppress late starts
from the same turn.
The [0.170.0 permission field](https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/core/src/hook_runtime.rs#L1026-L1034)
reports approval policy. Explicit plan flags and proposed plan messages suppress holds.

## Same-thread checks

The synchronous Stop hook still asks for long waits first. On an eligible unblocked parent
Stop, the monitor records open command and direct child IDs from this user request. A final
line such as `agent-services check in 30 seconds` requests a single timed check (1 to 7200
seconds). Use it only for an outstanding check, never as a completion marker. A plan alone
does not start a timer. Questions, plan mode, pauses, interruptions, session end and newer
user input cancel eligibility.

The asynchronous Stop command uses Node when available and Windows PowerShell 5.1
otherwise on Windows. On macOS and Linux it needs Node. The sh launcher alone returns
`{}` and cannot wake a thread, even when JXA handles ordinary hooks. No Python is required.
The monitor issues a receipt for the current turn. One observer claims it under the session
lock and can wait two hours. The hook timeout is 7,230 seconds to allow for launch and delivery.
It polls locally every second for the first minute, every five seconds until five minutes,
then every 15 seconds, shortening the last sleep for a timer. Waiting uses no model turns.

It checks for a collected command, a matching completed or failed command in the last MiB
of paginated history, a direct child return or a requested timer. Declined and interrupted
commands do not trigger a wake. Legacy history may lack the item and PostToolUse can wait
for collection. Missing signals expire silently. Keep the session open. The observer checks
host liveness on each poll and stops if another turn replaces the receipt. No service is installed.

The observer probes `codex app-server daemon version` and requires a running server before
`codex queue --thread <session UUID> --resume --message ...`. The CLI must be on PATH
(codex.exe on Windows). A failed probe leaves a note for the next prompt. Under the session
lock it rechecks the original receipt and reserves one event before sending. The message is
visible and grants no permission. A user prompt, interrupt or server failure can race the
send. A queued message may arrive late even after a CLI warning. The prompt hook checks
the event and tells the model to ignore duplicates and input pending for five minutes or more. There is no automatic retry.
An unacknowledged reservation prevents further queues in that thread.

Checks default on with monitoring. Type `wake off` or `wake on` separately to change only
automatic follow-ups, or `monitor off` to disable both. Use `op status` to check settings,
attempts and outstanding input. Each user request permits at most three follow-ups, with
minimum waits of 2, 8 and 24 seconds from each eligible Stop. Normal quota and permissions
apply. The caller verified same-thread delivery, monitor off, the cap and timers on Windows
CLI 0.170.0 in round four. The runtime ports, longer waits, failure delivery, interactive TUI
and Desktop still need live verification.

## Modules

The core checks `guards`, `monitor`, then `project`. A held child retains ownership and its job. Absent files are skipped.
Register space-separated event names on line one. PostToolUse loads the small project_tool file. PowerShell loads project_ops for operations and project_git for operations or dirty snapshots.
Use ASCII in PowerShell source. Keep both implementations in sync.

```powershell
# events PreToolUse Operation
function Invoke-GuardsPreToolUse($e, $s) { return @{notice='Example'} }
function Invoke-GuardsOperation($e, $s) { if ($e.op -eq 'example') { return @{ok=$true} } }
```

```js
// events PreToolUse Operation
function PreToolUse(e, s) { return {notice: 'Example'}; }
function Operation(e, s) { if (e.op === 'example') return {ok: true}; }
```

Save these as `ps/guards.ps1` and `js/guards.js`. JS has a host adapter named `h`.
The first argument is the event, the second a mutable dictionary for this module.
Use JSON values only. Store IDs, names, counters and times. Keep all content out of state.
Return nothing or a dictionary of optional nonempty strings. PreToolUse `deny` takes
priority and skips subsequent handlers. Stop and SubagentStop accept `hold`.
Supported events join `context` with newlines up to 4096 characters, then fall back
to the first `notice`. No decision grants permission. Exceptions return `{}`.
For Operation, inspect `op` and `args` and return a result only for operations you own.
