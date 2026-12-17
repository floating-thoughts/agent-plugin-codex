// events SessionStart UserPromptSubmit PreToolUse PostToolUse SubagentStart SubagentStop Interrupt Stop SessionEnd Operation
'use strict';

function plan(cwd) {
    let dir = cwd;
    for (let depth = 0; depth < 9; depth++) {
        const path = h.path(dir, 'agent-state.md');
        if (h.exists(path)) {
            if (!h.regular(path, 262144)) break;
            const text = h.read(path);
            return {stamp: h.hash(h.time(path) + '\n' + text), text};
        }
        if (h.exists(h.path(dir, '.git')) || dir === h.parent(dir)) break;
        dir = h.parent(dir);
    }
    return {stamp: '', text: ''};
}

function steps(text) {
    let active = false;
    const seen = [], ids = [];
    for (const line of text.split(/\r?\n/)) {
        if (line.length > 500) continue;
        const heading = /^\s{0,3}(#{1,3})\s+(.*)$/.exec(line);
        if (heading) active = heading[1].length > 1 && /^plan\b/i.test(heading[2].trim());
        if (!active) continue;
        const item = /^\s*(?:[-*+]|\d{1,3}[.)]) +\[([ xX~])\] +([A-Za-z0-9][\w.-]{0,39}) *: *(.*)$/.exec(line);
        if (!item || seen.indexOf(item[2]) >= 0) continue;
        seen.push(item[2]);
        const waiting = /\b(?:waiting|wait|blocked)[ _-]+(?:(?:for|on)[ _-]+)?(?:the[ _-]+)?user\b/i;
        if (!/x/i.test(item[1]) && !waiting.test(item[3])) ids.push(item[2]);
        if (seen.length >= 1000) break;
    }
    return ids;
}

function init(e, s) {
    if (s.actors) return;
    s.baseline = plan(e.cwd).stamp;
    s.enabled = true;
    s.paused = false;
    s.total = s.holds = 0;
    s.actors = [];
    s.children = [];
    s.pending = [];
}

function actor(e, s) {
    init(e, s);
    const id = e.agent_id || '';
    for (const a of s.actors) if (a.id === id) return a;
    const a = {id, shells: [], progress: 0, last: '', post: ''};
    s.actors.push(a);
    return a;
}

function SessionStart(e, s) {
    init(e, s);
    if (!e.agent_id) delete s.idleTurn;
}

function UserPromptSubmit(e, s) {
    init(e, s);
    if (e.agent_id) return;
    const idle = s.idleTurn;
    delete s.idleTurn;
    const message = e.prompt.trim();
    if (message.startsWith('Automatic agent-services follow-up ')) {
        const p = s.wakePending;
        const match = p && message.startsWith('Automatic agent-services follow-up [' + p.id + ' at ' + p.at + ']');
        if (match) delete s.wakePending;
        if (!match || p.turn !== idle || idle !== s.turn || !s.enabled || s.wakeEnabled === false || s.paused || p.stale ||
            Date.now() - p.at >= 300000) {
            s.skipWakeTurn = e.turn_id;
            return {context:'Ignore this automatic follow-up. It is stale, already handled or disabled. Do no work and do not resume the plan.'};
        }
        s.turn = e.turn_id;
        s.turnAt = Date.now();
        s.turnCalls = 0;
        return {context:'Automatic event only. Verify the result. Ignore if handled, interrupted, monitoring is off or the user has written since. No new permission.'};
    }
    if (s.wakePending) s.wakePending.stale = true;
    if ((e.source == null || ['user','composer'].includes(e.source)) && /^monitor (off|on)$/i.test(e.prompt.trim()))
        s.enabled = /on$/i.test(e.prompt.trim());
    if (e.source != null && !['user','composer'].includes(e.source)) return;
    if (/^wake (off|on)$/i.test(message)) s.wakeEnabled = /on$/i.test(message);
    const pause = /^(?:please\s+)?(?:stop(?:\s+it)?|pause|cancel|that['\u2019]s\s+enough|hold\s+on|wait|停止|暂停|取消|停|停一下|先停|别做了|算了)[.!\u3002\uff01]*$/i.test(e.prompt.trim());
    if (pause) s.paused = true;
    if (s.turn === e.turn_id) return;
    s.turn = e.turn_id;
    s.wakes = 0;
    s.woken = [];
    delete s.skipWakeTurn;
    s.userAt = s.turnAt = Date.now();
    s.turnCalls = 0;
    s.holds = 0;
    s.paused = pause;
    const notes = [];
    if (s.wakeNote) {
        notes.push('Automatic follow-up skipped because no local Codex server answered. Check outstanding results if still relevant.');
        delete s.wakeNote;
    }
    if (s.enabled && !s.paused && s.interrupted && s.interrupted.length) {
        const ids = s.interrupted.join(', ');
        s.interrupted = [];
        notes.push('Children open at interrupt: ' + ids + '. Check their status and the handover before any user-requested restart.');
    }
    if (notes.length) return {context:notes.join('\n')};
}

function Interrupt(e, s) {
    init(e, s);
    s.paused = true;
    s.interrupted = s.children.filter(c => !c.owner).map(c => c.id).slice(0,8);
    delete s.idleTurn;
}

function SessionEnd(e, s) {
    if (!e.agent_id) delete s.idleTurn;
}

function PreToolUse(e, s) {
    const a = actor(e, s);
    if (!a.id) delete s.idleTurn;
    if (!a.id && e.turn_id === s.turn && s.lastCall !== e.tool_use_id) {
        s.turnCalls = (s.turnCalls || 0) + 1;
        s.lastCall = e.tool_use_id;
    }
    if (e.tool_name === 'Bash' && a.shells.indexOf(e.tool_use_id) < 0) {
        a.shells.push(e.tool_use_id);
        if (!a.times) a.times = [];
        a.times.push({id:e.tool_use_id, at:Date.now()});
    }
}

function pending(s) {
    const cutoff = Date.now() - 600000;
    s.pending = s.pending.filter(p => p.at >= cutoff);
    return s.pending;
}

function PostToolUse(e, s) {
    const a = actor(e, s);
    if (a.post === e.tool_use_id) return;
    const spawn = /spawn_agent$/.test(e.tool_name);
    if (spawn && a.spawnIds && a.spawnIds.indexOf(e.tool_use_id) >= 0) return;
    a.post = e.tool_use_id;
    a.progress++;
    if (e.tool_name === 'Bash') {
        if (!a.id && s.idleTurn && s.wait.shells.includes(e.tool_use_id)) {
            const result = e.tool_response || {};
            const text = typeof result === 'string' ? result.trim() : '';
            let code = result.exit_code ?? result.exitCode;
            if (text) {
                const rules = JSON.parse(h.read(h.path(h.parent(h.dir), 'guards.json')));
                const match = new RegExp(rules.exit, 'i').exec(text);
                if (match) code = Number(match[1]);
            }
            if (/^(declined|interrupted|cancelled|canceled|rejected|aborted|denied)$/i.test(result.status) ||
                result.interrupted || result.declined || result.denied || result.permissionDecision === 'deny' ||
                /^(?:exec command )?(?:rejected|declined|interrupted|aborted) by (?:the )?user\b/i.test(text))
                s.wait.skipped.push(e.tool_use_id);
            else if (/^(failed|error)$/i.test(result.status) || (Number.isInteger(code) && code !== 0))
                s.wait.failed.push(e.tool_use_id);
        }
        a.shells = a.shells.filter(id => id !== e.tool_use_id);
        a.times = (a.times || []).filter(t => {
            if (t.id !== e.tool_use_id) return true;
            s.shellMs = (s.shellMs || 0) + Math.max(0, Date.now()-t.at);
            return false;
        });
    }
    if (spawn) {
        const result = e.tool_response || {};
        const agent = e.tool_name === 'spawn_agent' && typeof result.agent_id === 'string' &&
            /^[A-Za-z0-9_.:-]{1,160}$/.test(result.agent_id) ? result.agent_id : '';
        const name = agent || result.task_name;
        if (result.error || result.is_error || result.isError || result.success === false ||
            result.ok === false || /^(error|failed)$/i.test(result.status) ||
            typeof name !== 'string' || (!agent && !/^[a-zA-Z0-9_.\/-]{1,160}$/.test(name))) return;
        if (!a.spawnIds) a.spawnIds = [];
        a.spawnIds.push(e.tool_use_id);
        s.dispatches = (s.dispatches || 0) + 1;
        // Both callbacks are async. V1 supplies a stable child ID. V2 only supplies a task name.
        if (agent && (s.closed || []).some(c => c.id === agent)) return;
        const started = s.children.find(c => agent ? c.id === agent : c.id !== a.id && c.unmatched && Date.now()-c.at < 10000);
        if (started) {
            started.name = name;
            started.owner = a.id;
            started.unmatched = false;
        } else pending(s).push({owner: a.id, name, agent, at: Date.now()});
    }
}

function SubagentStart(e, s) {
    init(e, s);
    if (s.children.some(c => c.id === e.agent_id)) return;
    if ((s.closed || []).some(c => c.id === e.agent_id && c.turn === e.turn_id)) return;
    const tasks = pending(s);
    const task = tasks.find(t => t.agent === e.agent_id) || tasks.find(t => !t.agent);
    if (task) tasks.splice(tasks.indexOf(task),1);
    s.children.push({owner:task ? task.owner : '', name:task ? task.name : e.agent_id,
        id:e.agent_id, at:Date.now(), unmatched:!task});
}

function work(e, s, a) {
    const p = a.id ? {stamp: ''} : plan(e.cwd);
    return {
        shells: a.shells,
        agents: s.children.concat(pending(s)).filter(c => c.owner === a.id).map(c => c.name),
        steps: p.stamp && p.stamp !== s.baseline ? steps(p.text) : [],
        stamp: p.stamp
    };
}

function question(message) {
    const paragraphs = (message || '').trim().split(/\r?\n\s*\r?\n/);
    return /[?\uff1f]/.test(paragraphs[paragraphs.length - 1]);
}

function reason(w) {
    const parts = [];
    for (const key of ['shells', 'agents', 'steps']) {
        const list = w[key];
        if (list.length) parts.push(list.length + ' ' + key + ' (' + list.slice(0, 10).join(', ') + ')');
    }
    return 'Open work: ' + parts.join(', ') + '. Collect results using empty write_stdin or wait_agent ' +
        'with the longest allowed timeout. Avoid short polling. Check the results and continue the next ready step. ' +
        'If a server or watcher runs on purpose or the rest needs the user, say so in the answer and stop.';
}

function Stop(e, s) {
    const a = actor(e, s);
    if (!a.id) delete s.idleTurn;
    if (!s.enabled || s.paused || s.skipWakeTurn === e.turn_id || s.holds >= 5 || s.total >= 20) return;
    if (e.permission_mode === 'plan' || e.plan_mode || e.collaboration_mode === 'plan') return;
    if (question(e.last_assistant_message) || /<proposed_plan>/i.test(e.last_assistant_message)) return;
    const w = work(e, s, a);
    const facts = h.hash([a.progress, w.stamp, w.shells.join(','), w.agents.join(',')].join('|'));
    if ((!w.shells.length && !w.agents.length && !w.steps.length) || facts === a.last ||
        (e.stop_hook_active && !a.last)) {
        if (!a.id && s.turn === e.turn_id && e.last_assistant_message && s.userAt && s.wakeEnabled !== false && !s.wakePending && s.wakes < 3) {
            const timer = /(?:^|\n)agent-services check in ([1-9]\d{0,3}) seconds?\.?$/i.exec(e.last_assistant_message.trim());
            const delay = timer && +timer[1] <= 7200 ? +timer[1] : 0;
            const shells = (a.times || []).filter(t => t.at >= s.userAt && !s.woken.includes(t.id)).map(t => t.id);
            const children = s.children.filter(c => !c.owner && c.at >= s.userAt).map(c => c.id);
            if (delay || shells.length || children.length) {
                s.idleTurn = e.turn_id;
                s.wait = {at:Date.now(), active:e.stop_hook_active, delay, shells, children, skipped:[], failed:[]};
            }
        }
        return;
    }
    a.last = facts;
    s.holds++;
    s.total++;
    const old = overdue(a,s);
    return {hold: reason(w) + (old.length ? ' Open for at least 10 minutes: ' + old.join(', ') +
        '. Check status before retrying. Do not kill intentional services.' : '')};
}

function SubagentStop(e, s) {
    const decision = Stop(e, s);
    if (decision) return decision;
    for (const c of s.children) {
        if (c.id === e.agent_id) {
            actor({agent_id: c.owner}, s).progress++;
            if (c.at) s.childMs = (s.childMs || 0) + Math.max(0, Date.now()-c.at);
        }
    }
    s.closed = (s.closed || []).concat({id:e.agent_id,turn:e.turn_id}).slice(-32);
    s.pending = s.pending.filter(t => t.agent !== e.agent_id);
    s.children = s.children.filter(c => c.id !== e.agent_id);
    s.actors = s.actors.filter(a => a.id !== e.agent_id);
}

function overdue(a,s) {
    return (a.times || []).concat(s.children.filter(c => c.owner === a.id))
        .filter(t => t.at && Date.now()-t.at >= 600000).map(t => t.id).slice(0,10);
}

function Operation(e, s) {
    if (e.op === 'wake' && e.args.length === 1 && /^(on|off)$/.test(e.args[0])) {
        if ((s.wakeEnabled !== false) !== (e.args[0] === 'on'))
            return {ok:false,error:'The user must type wake ' + e.args[0] + ' as a separate prompt.'};
    } else if (e.op === 'monitor' && e.args.length === 1 && /^(on|off)$/.test(e.args[0])) {
        if (s.enabled !== (e.args[0] === 'on'))
            return {ok:false,error:'The user must type monitor ' + e.args[0] + ' as a separate prompt.'};
    } else if (e.op !== 'status') return;
    const w = work(e, s, actor(e, s));
    return {enabled:s.enabled, wake_enabled:s.wakeEnabled !== false, wakes:s.wakes || 0, wake_pending:!!s.wakePending, shells: w.shells, agents: w.agents, steps: w.steps,
        overdue:overdue(actor(e,s),s),turn_started:s.turnAt || null,turn_calls:s.turnCalls || 0,
        dispatches:s.dispatches || 0, shell_ms:s.shellMs || 0, child_ms:s.childMs || 0};
}
