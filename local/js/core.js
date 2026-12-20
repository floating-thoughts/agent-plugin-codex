'use strict';

const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
    'SubagentStart', 'SubagentStop', 'Interrupt', 'PreCompact', 'PostCompact', 'Stop', 'SessionEnd'];
const tools = ['Bash', 'spawn_agent', 'collaborationspawn_agent', 'apply_patch'];
const fields = ['session_id', 'turn_id', 'hook_event_name', 'cwd', 'transcript_path', 'model',
    'permission_mode', 'agent_id', 'agent_type', 'agent_transcript_path', 'stop_hook_active',
    'last_assistant_message', 'tool_name', 'tool_input', 'tool_use_id', 'tool_response',
    'prompt', 'trigger', 'source', 'reason', 'collaboration_mode', 'plan_mode'];
const week = 7 * 86400000;

function id(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
}

function valid(e) {
    const name = e.hook_event_name;
    if (Object.keys(e).some(key => fields.indexOf(key) < 0)) return false;
    if (events.indexOf(name) < 0 || !id(e.session_id) || typeof e.cwd !== 'string') return false;
    if (e.agent_id != null && !id(e.agent_id)) return false;
    if (name === 'SessionStart' || name === 'SessionEnd') return true;
    if (!id(e.turn_id)) return false;
    if (/^Subagent/.test(name) && !e.agent_id) return false;
    if (/Stop$/.test(name)) {
        return typeof e.stop_hook_active === 'boolean' && ['plan','default','acceptEdits','dontAsk','bypassPermissions'].indexOf(e.permission_mode) >= 0 &&
            (typeof e.last_assistant_message === 'string' || e.last_assistant_message === null);
    }
    if (/ToolUse$/.test(name)) return tools.indexOf(e.tool_name) >= 0 && id(e.tool_use_id) && e.tool_input != null;
    return name !== 'UserPromptSubmit' || typeof e.prompt === 'string';
}

function merge(name, decisions) {
    function values(key) {
        return decisions.map(d => d && d[key]).filter(s => typeof s === 'string' && s);
    }
    const deny = values('deny')[0];
    if (deny && name === 'PreToolUse') {
        return {hookSpecificOutput: {hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: deny}};
    }
    const hold = values('hold')[0];
    if (hold && /Stop$/.test(name)) return {decision: 'block', reason: hold};
    const context = values('context').join('\n').slice(0, 4096);
    if (context && /^(SessionStart|UserPromptSubmit|SubagentStart|PreToolUse|PostToolUse)$/.test(name)) {
        return {hookSpecificOutput: {hookEventName: name, additionalContext: context}};
    }
    const notice = values('notice')[0];
    return notice ? {systemMessage: notice} : {};
}

function dispatch(h, e, state) {
    const name = e.hook_event_name;
    const decisions = [];
    if (name === 'Operation' && e.op === 'log') {
        const day = e.args[0] || new Date().toISOString().slice(0,10);
        if (e.args.length > 1 || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
            !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day)
            return {ok:false,error:'Expected a UTC day YYYY-MM-DD.'};
        return {day, events:(state.events || []).filter(r => new Date(r.at).toISOString().slice(0,10) === day)};
    }
    if (name === 'Operation' && e.op === 'check' && !e.args.length) {
        const rules = JSON.parse(h.read(h.path(h.parent(h.dir),'guards.json')));
        const modules = ['monitor','guards','project','project_tool'];
        const ok = Array.isArray(rules.commands) && rules.commands.length > 0 &&
            modules.every(m => h.source(m).startsWith('// events '));
        return {ok, observed_at:state.updated, runtime:typeof process === 'undefined' ? 'JXA' : 'Node',
            ...(ok ? {} : {error:'Missing local rules or modules.'})};
    }
    if (name === 'Operation' && e.op === 'audit') {
        const refusals = state.audit || [];
        const verified = refusals.every((r,i) => (!i || r.prev === refusals[i-1].hash) &&
            r.hash === h.hash([r.prev,r.at,r.tool,r.reason].join('\n')));
        return {refusals,verified};
    }
    if (name === 'PostCompact' && !e.agent_id) {
        state.recall = true;
        state.project.compactions = (state.project.compactions || 0) + 1;
    }
    if (name === 'PostCompact') return {};
    const recall = !e.agent_id && (name === 'SessionStart' && e.source === 'compact' ||
        state.recall && /^(SessionStart|UserPromptSubmit|PreToolUse)$/.test(name));
    if (recall || !e.agent_id && name === 'SessionStart' && e.source === 'clear') {
        state.project.spanStart = Date.now();
        state.project.reminder = false;
        state.recall = false;
        state.hint = false;
        state.project.large = false;
        state.project.prompts = state.project.edits = 0;
        for (const phase of ['implement','test','review','deliver']) delete state.project[phase];
    }
    const status = e.op === 'status' ? {compactions:state.project.compactions || 0,
        override:!!(state.guards.session || state.guards.turn),refusals:(state.audit || []).length} : {};
    const usage = name === 'PreToolUse' && /\bop status\b/.test(e.tool_input.command || '');

    // A held child is still running. Do not drop its ownership or close its job.
    const order = name === 'SubagentStop' ? ['monitor','guards','project'] : ['guards','monitor','project'];
    for (const module of order) {
        const source = module === 'project' && name === 'PostToolUse' ? 'project_tool' : module;
        if (module === 'project' && name === 'PreToolUse' && !recall && !usage) continue;
        const path = h.path(h.dir,source + '.js');
        if (!h.exists(path)) continue;
        const code = h.source(source);
        const registered = code.split('\n',1)[0].trim().split(/\s+/).slice(2).includes(name);
        const scan = module === 'project' && (recall || usage || /^(SessionStart|UserPromptSubmit)$/.test(name));
        if (!registered && !scan) continue;
        const handlers = new Function('h', code + '\nreturn {event:' + (registered ? name : 'null') +
            ',scan:typeof transcript === "function" && transcript};')(h);
        if (scan && handlers.scan) {
            const info = handlers.scan(e,state.project,recall);
            if (info) decisions.push({context:info});
        }
        if (!registered) continue;
        const decision = handlers.event(e, state[module]);
        if (name === 'Operation' && decision) {
            if (e.op !== 'status') return decision;
            Object.assign(status, decision);
        }
        decisions.push(decision);
        if (name === 'SubagentStop' && decision && decision.hold) break;
        if (name === 'PreToolUse' && decision && decision.deny) {
            const rows = state.audit || [];
            const r = {at:Date.now(),tool:e.tool_name,reason:decision.audit || decision.deny,prev:rows.length ? rows[rows.length-1].hash || '' : ''};
            r.hash = h.hash([r.prev,r.at,r.tool,r.reason].join('\n'));
            state.audit = rows.concat(r).slice(-50);
            if (recall) state.recall = true;
            break;
        }
    }
    if (name === 'Operation') return status;
    if (!e.agent_id && !state.hint && h.exists(h.path(h.dir,'project.js')) && (name === 'SessionStart' || recall || name === 'UserPromptSubmit' &&
        /\b(agent-services|inbox|task state|monitor|override|audit|jobs|checkpoint|plan|deliver)\b/i.test(e.prompt)) &&
        (recall || name === 'UserPromptSubmit' || decisions.some(d => d && d.context) ||
        ['.agent','agent-state.md','.git'].some(file => h.exists(h.path(e.cwd,file))))) {
        const dir = h.parent(h.dir);
        const cmd = /^[A-Za-z]:|^\\\\/.test(dir) ?
            "powershell -NoProfile -ExecutionPolicy Bypass -File '" + h.path(dir,'as.ps1').replace(/'/g,"''") + "'" :
            "sh '" + h.path(dir,'as.sh').replace(/'/g,"'\\''") + "'";
        const line = 'agent-services local: ' + cmd + ' op status';
        if (line.length <= 300 && !/[\r\n]/.test(line)) {
            decisions.unshift({context:line});
            state.hint = true;
        }
    }
    return merge(name, decisions);
}

function lock(h, path) {
    for (let i = 0; i < 10; i++) {
        if (h.lock(path)) return;
        if (h.exists(path) && Date.now() - h.time(path) > 10000) h.remove(path);
        h.sleep();
    }
    throw Error('busy');
}

function sessions(h, dir, folder) {
    let newest = null, time = 0;
    for (const name of h.files(dir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = h.path(dir, name);
        try {
            if (Date.now() - h.time(file) > week) {
                if (folder) continue;
                if (!h.lock(file + '.lock')) continue;
                try {
                    if (Date.now() - h.time(file) > week) h.remove(file);
                } finally {
                    h.remove(file + '.lock');
                }
            } else if (folder && h.regular(file, 1048576)) {
                const state = JSON.parse(h.read(file));
                if (state.folder === folder && state.updated >= time) {
                    time = state.updated;
                    newest = file;
                }
            }
        } catch (_) {}
    }
    return newest;
}

function installedData(h) {
    const m = /^(.*[\\/]plugins)[\\/]cache[\\/]([^\\/]+)[\\/]([^\\/]+)[\\/][^\\/]+[\\/]local[\\/]js$/i.exec(h.dir);
    return m && h.path(m[1], 'data', m[3] + '-' + m[2]);
}

function main(h, args) {
    const op = args[0] === 'op';
    if (op) {
        h.data = h.data || installedData(h);
        if (!h.data || !h.absolute(h.data)) return {ok:false,error:'Run the installed plugin entry from the project.'};
        const dir = h.path(h.data, 'local', 'v1');
        const file = h.exists(dir) && sessions(h, dir, h.hash(h.cwd));
        if (!file) return {ok:false,error:'No recent session here. Check hook trust and the working folder.'};
        const state = JSON.parse(h.read(file));
        if (state.v !== 1 || state.folder !== h.hash(h.cwd)) return {ok:false,error:'Invalid local session.'};
        const result = dispatch(h, {hook_event_name:'Operation',cwd:h.cwd,op:args[1],args:args.slice(2)}, state);
        return Object.keys(result).length ? result : {ok:false,error:'Unknown operation or invalid arguments.'};
    }
    if (args[0] !== 'hook' || !h.data || !h.absolute(h.data)) return {};
    const e = JSON.parse(h.input());
    if (!valid(e) || !h.absolute(e.cwd)) return {};
    const dir = h.path(h.data, 'local', 'v1');
    h.mkdir(dir);
    const folder = h.hash(e.cwd);
    if (e.hook_event_name === 'SessionStart') sessions(h, dir, null);
    const file = h.path(dir, h.hash(e.session_id) + '.json');
    lock(h, file + '.lock');
    try {
        const fresh = !h.exists(file) || Date.now() - h.time(file) > week;
        const state = fresh ? {v:1,folder,guards:{},monitor:{},project:{}} : JSON.parse(h.read(file));
        if (state.v !== 1) return {};
        const offline = state.monitor.wakeNote;
        const result = dispatch(h, e, state);
        if (offline && !state.monitor.wakeNote && e.hook_event_name === 'UserPromptSubmit')
            result.systemMessage = 'Automatic follow-up skipped because no local Codex server answered.';
        state.updated = Date.now();
        // A fixed event/outcome vocabulary only. Never retain event bodies or decision text.
        const action = result.decision === 'block' ? 'hold' :
            result.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' :
            Object.keys(result).length ? 'note' : 'none';
        state.events = (state.events || []).concat({at:state.updated,event:e.hook_event_name,action}).slice(-100);
        const text = JSON.stringify(state);
        if (text.length > 1048576) return {};
        h.write(file, text);
        return result;
    } finally {
        h.remove(file + '.lock');
    }
}
