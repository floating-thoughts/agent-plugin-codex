"""Static checks for this Codex plugin package. Run: python tests/check_package.py (repo root as cwd or as the first argument)."""
import json, re, sys, pathlib
R = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent); fails = []
def ok(c, m): (None if c else fails.append(m))
j = {p: json.loads((R / p).read_text(encoding="utf-8")) for p in
     [".codex-plugin/plugin.json", ".mcp.json", "hooks/hooks.json", ".agents/plugins/marketplace.json"]}
man = j[".codex-plugin/plugin.json"]
ok(man["name"] == "agent-services" and re.fullmatch(r"\d+\.\d+\.\d+(-beta\.\d+)?", man["version"]), "manifest name/version")
ok(all("agent-plugin-codex" in man["interface"][k] for k in ("websiteURL", "privacyPolicyURL", "termsOfServiceURL")), "manifest URLs")
for k in ("privacyPolicyURL", "termsOfServiceURL"):
    ok((R / man["interface"][k].rsplit("/blob/main/", 1)[1]).exists(), f"{k} target file exists")
srv = j[".mcp.json"]["mcpServers"]["agent-services"]
ok(srv == {"type": "http", "url": "https://svc.yzcanadianholdings.com/mcp", "oauth": {"clientId": "agent-services-codex"}}, ".mcp.json")
mk = j[".agents/plugins/marketplace.json"]
ok(mk["plugins"][0]["name"] == man["name"] and "version" not in mk["plugins"][0], "marketplace entry")
H = j["hooks/hooks.json"]["hooks"]
expect = {
 "SessionStart": [(None, "hook_session", {"event": "SessionStart"}, 5)],
 "UserPromptSubmit": [(None, "hook_session", {"event": "UserPromptSubmit"}, 5)],
 "PreToolUse": [("collaborationspawn_agent", "hook_spawn", {"v": "v2", "task": "${tool_input.task_name}"}, 5),
                ("spawn_agent", "hook_spawn", {"v": "v1", "turn": "${turn_id}"}, 5)],
 "PostModelRequest": [(None, "hook_usage", {"model": "${model}", "status": "${status}", "usage": "${token_usage}"}, 2)],
}
matcher = "Bash|collaborationspawn_agent|spawn_agent|apply_patch"
local = {"SessionStart": None, "UserPromptSubmit": None, "PreToolUse": matcher, "PostToolUse": matcher,
         "SubagentStart": None, "SubagentStop": None, "Stop": None, "PreCompact": None, "PostCompact": None, "Interrupt": None, "SessionEnd": None}
command = {"type": "command", "command": 'sh "$PLUGIN_ROOT/local/as.sh" hook',
           "commandWindows": 'foreach ($d in $env:Path.Split(\';\')) { if ($d -match \'^[A-Za-z]:[\\\\/]\' -and [IO.File]::Exists("$d\\node.exe")) { try { & "$d\\node.exe" "$env:PLUGIN_ROOT\\local\\js\\node.js" hook 2>$null; if (!$LASTEXITCODE) { exit 0 } } catch {}; break } }; if ($PSVersionTable.PSEdition -eq \'Desktop\') { try { & "$env:PLUGIN_ROOT\\local\\as.ps1" hook; exit 0 } catch {} }; cmd.exe /d /s /c """%PLUGIN_ROOT%\\local\\as.cmd"" hook"', "timeout": 5}
ok(set(H) == set(expect) | set(local), "hook events")
allowed = {"${tool_input.task_name}", "${turn_id}", "${model}", "${status}", "${token_usage}"}
for ev, groups in H.items():
    remote, commands = [], []
    for g in groups:
        m = g.get("matcher")
        ok(set(g) <= {"matcher", "hooks"} and g["hooks"], f"{ev} hook group")
        # Codex 0.170 hooks/src/engine/matcher.rs: [A-Za-z0-9_|]+ is an exact (pipe-separated) match, not a regex
        ok(m is None or re.fullmatch(r"[A-Za-z0-9_|]+", m), f"{ev} matcher {m} is exact")
        for h in g["hooks"]:
            if h.get("type") == "command":
                commands.append((m, h))
                continue
            remote.append((m, h.get("tool"), h.get("input"), h.get("timeout")))
            ok(h.get("type") == "mcp_tool" and h.get("server") == "agent-services", f"{ev} handler type/server")
            ok(set(h) <= {"type", "server", "tool", "input", "timeout", "statusMessage"}, f"{ev} handler keys valid for mcp_tool")
            for v in h.get("input", {}).values():
                for ph in re.findall(r"\$\{[^}]*\}", v): ok(ph in allowed, f"placeholder {ph}")
    ok(remote == expect.get(ev, []), f"{ev} remote hooks exact")
    want = {**command, "async": True} if ev in ("PostToolUse", "SubagentStart") else command
    extra = [(None, {'type': 'command', 'command': 'exec /bin/sh "$PLUGIN_ROOT/local/as.sh" wake', 'commandWindows': 'try { & "$env:PLUGIN_ROOT\\local\\wake.ps1" } catch { & "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$env:PLUGIN_ROOT\\local\\wake.ps1" $PID }', 'timeout': 7230, 'async': True})] if ev == 'Stop' else []
    if ev in ("SessionStart", "UserPromptSubmit"):
        push = {"type": "command", "command": 'exec /bin/sh "$PLUGIN_ROOT/local/as.sh" goal-push',
                "commandWindows": 'try { & "$env:PLUGIN_ROOT\\local\\wake.ps1" -GoalPush } catch { & "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$env:PLUGIN_ROOT\\local\\wake.ps1" $PID -GoalPush }',
                "timeout": 86400 if ev == "SessionStart" else 8}
        if ev == "SessionStart":
            push["async"] = True
        extra.append((None, push))
    ok(commands == extra + ([(local[ev], want)] if ev in local else []), f"{ev} local hooks exact")
for name in ("as.cmd", "as.ps1", "as.sh", "ps/core.ps1", "ps/monitor.ps1",
             "js/core.js", "js/monitor.js", "js/guards.js", "js/envguard.cjs", "js/project.js", "js/project_tool.js", "ps/guards.ps1", "ps/project.ps1", "ps/project_tool.ps1", "guards.json", "js/node.js", "js/jxa.js", "ps/project_ops.ps1", "ps/project_git.ps1", "wake.ps1", "ps/wake.ps1", "js/wake.js", "README.md"):
    path = R / "local" / name
    ok(path.is_file() and path.stat().st_size, f"local/{name} missing or empty")
    if path.is_file() and path.suffix in {".cmd", ".ps1"}:
        ok(path.read_bytes().isascii(), f"local/{name} must be ASCII")
sk = (R / "skills/agent-services/SKILL.md").read_text(encoding="utf-8")
ok(sk.startswith("---\nname: agent-services\ndescription: "), "skill frontmatter")
tools = {"status", "lesson_lookup", "router_advice", "checkpoint_advice", "setup", "setup_methods", "setup_sharing"}
named = set(re.findall(r"^- `([a-z_]+)`:", sk, re.M)); ok(named <= tools and named, f"skill tool names {named - tools}")
ok("upgrade agent-plugin-codex" in sk and mk["name"] == "agent-plugin-codex", "skill upgrade command matches marketplace name")
print("FAIL:\n" + "\n".join(fails) if fails else "all checks passed"); sys.exit(1 if fails else 0)
