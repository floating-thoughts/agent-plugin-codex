// events UserPromptSubmit PreToolUse PostToolUse SubagentStart SubagentStop SessionEnd Operation
'use strict';

function rules() {
    return JSON.parse(h.read(h.path(h.parent(h.dir), 'guards.json')));
}

function matches(pattern, text) {
    return new RegExp(pattern, 'i').test(text);
}

function any(patterns, text) {
    return patterns.some(pattern => matches(pattern, text));
}

function decodeCommand(value) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4) return '';
    let bits = 0, count = 0, low = -1, text = '';
    for (const c of value.replace(/=+$/, '')) {
        bits = (bits << 6) | alphabet.indexOf(c);
        count += 6;
        if (count < 8) continue;
        count -= 8;
        const b = (bits >> count) & 255;
        if (low === -1) low = b;
        else {
            text += String.fromCharCode(low + 256 * b);
            low = -1;
        }
    }
    return text;
}

function program(word) {
    return word.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|com|bat)$/, '');
}

function nested(prog, args) {
    let i = 0;
    if (prog === 'ssh' || prog === 'wsl') {
        const takesValue = prog === 'ssh' ? /^-[a-zA-Z]*[BbcDEeFIiJLlmOoPpQRSWw]$/ :
            /^(-d|--distribution|-u|--user|--cd|--shell-type|--distribution-id)$/i;
        while (i < args.length && /^-/.test(args[i])) {
            const flag = args[i++];
            if (/^(--|-e|--exec)$/.test(flag)) break;
            if (takesValue.test(flag)) i++;
        }
        return args.slice(prog === 'ssh' ? i + 1 : i).join(' ');
    }
    if (/^(iex|invoke-expression)$/.test(prog)) return args.join(' ');
    if (!/^(cmd|bash|sh|zsh|dash|ksh|powershell|pwsh)$/.test(prog)) return '';
    for (; i < args.length; i++) {
        const flag = args[i].toLowerCase();
        if (prog === 'cmd') {
            if (/^\/[ck]$/.test(flag)) return args.slice(i + 1).join(' ');
        } else if (prog === 'pwsh' || prog === 'powershell') {
            if (/^-f(?:i.*)?$/.test(flag)) break;
            if (/^(-c|\/c|-com(?:m(?:a(?:nd?)?)?)?)$/.test(flag)) return args.slice(i + 1).join(' ');
            if (/^-(e|ec|en|enc)$/.test(flag) || (flag.length >= 4 && '-encodedcommand'.indexOf(flag) === 0)) {
                return decodeCommand(args[i + 1] || '');
            }
            if (!/^-/.test(flag)) return args.slice(i).join(' ');
            if (/^-(ex|ep|w|o|in|if|ps|v|config|settings|custom)/.test(flag)) i++;
        } else {
            if (/^-[a-z]*c[a-z]*$/.test(flag)) return args[i + 1] || '';
            if (!/^-/.test(flag)) break;
        }
    }
    return '';
}

function gitArgs(args) {
    let i = 0, disabled = false;
    while (i < args.length && /^-/.test(args[i])) {
        const flag = args[i++];
        if (/^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(flag)) {
            if (flag === '-c' && /^core\.hooksPath=(?:\/dev\/null|nul|)$/i.test(args[i])) disabled = true;
            i++;
        }
    }
    const sub = args[i++];
    if (!sub) return '';
    if (disabled && /^(commit|push|merge|rebase|am)$/.test(sub)) return 'hooks-disabled';
    const words = [sub];
    for (; i < args.length; i++) {
        const arg = args[i];
        if (sub === 'commit' && /^(-[a-zA-Z]*[mFCc]|--message|--file|--author|--date|--trailer)$/.test(arg)) {
            words.push(arg);
            i++;
            continue;
        }
        if (arg === '--' && !/^(checkout|restore|add)$/.test(sub)) break;
        words.push(/\s/.test(arg) ? 'Q' : arg);
    }
    if (/^(push|clean|commit)$/.test(sub) && words.some(x => /^(--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/.test(x) &&
        (sub !== 'commit' || x === '--dry-run'))) return '';
    if (sub === 'restore' && words.some(x => /^(-S|--staged)$/.test(x)) &&
        !words.some(x => /^(-W|--worktree)$/.test(x))) return '';
    return words.join(' ');
}

function stage(words, r, others, depth, names, piped) {
    const raw = words.join(' ');
    if (matches(r.member, raw)) return '';
    if (/^\(.*\)$/.test(raw)) return inspect(raw.slice(1, -1), r, others, depth + 1);
    let i = 0;
    while (i < words.length) {
        const word = words[i], prog = program(word);
        if (/^(?:[A-Za-z_]\w*=|\$[\w:]+=)/.test(word) || /^(time|nohup|command|exec|call|doas|nice)$/.test(prog)) i++;
        else if (/^\$[\w:]+$/.test(word) && words[i + 1] === '=') i += 2;
        else if (prog === 'sudo') {
            i++;
            while (i < words.length && /^-/.test(words[i])) i += /^-[ugpCDhrtU]$/.test(words[i]) ? 2 : 1;
        } else if (prog === 'env') {
            let clean = false;
            i++;
            while (i < words.length && /^(-|[A-Za-z_]\w*=)/.test(words[i])) {
                const arg = words[i++];
                if (/^(-|-i|--ignore-environment|--help|--version)$/.test(arg)) clean = true;
                if (/^(-u|--unset|-C|--chdir)$/.test(arg)) i++;
                if (/^(-S|--split-string)$/.test(arg)) return inspect(words.slice(i).join(' '), r, others, depth + 1);
            }
            if (i >= words.length && !clean && !names) return r.secret;
        } else break;
    }
    if (i >= words.length) return '';
    const prog = program(words[i]), args = words.slice(i + 1);
    const inner = nested(prog, args);
    if (inner) return inspect(inner, r, others, depth + 1);
    const line = [prog].concat(args.map(x => /\s/.test(x) ? 'Q' : x)).join(' ');
    if (!names) {
        if (matches(r.readers, prog) && args.some(x => !/^-/.test(x) && matches(r.secretPath, x.replace(/\\/g, '/')))) return r.secret;
        if (/^(reg|get-itemproperty|gp|get-item|gi)$/.test(prog)) {
            const key = args.slice(prog === 'reg' ? 1 : 0).filter(x => !/^[/-]/.test(x)).join(' ').replace(/[\\/]+/g, '/');
            const named = prog === 'reg' ? !/^query$/i.test(args[0]) || args.some(x => /^[/-]ve?$/i.test(x)) :
                args.some(x => /^-n(?:a(?:me?)?)?$/i.test(x));
            if (!named && matches(r.envKey, key)) return r.secret;
        }
        const justNames = /^(get-childitem|gci|ls|dir)$/.test(prog) && args.some(x => /^-name$/i.test(x));
        if (!justNames && any(r.dump, line)) return r.secret;
    }
    const git = prog === 'git' ? gitArgs(args) : '';
    for (const row of r.commands) {
        if (row.when === 'others_running' && (!others || !git)) continue;
        let value = line;
        if (row.scope === 'git') value = git;
        else if (row.id === 'takes_everything') value = 'git ' + git;
        else if (row.id === 'cat_without_input' && piped) continue;
        else if (row.flags === 'i') value = line.replace(/ -(filter|include|exclude) \S+/gi, '');
        if (new RegExp(row.pattern, row.flags || '').test(value)) return row.reason;
    }
    return '';
}

function inspect(input, r, others, depth) {
    if (!input || depth > 6 || input.length > 100000) return '';
    let text = input.replace(new RegExp(r.hereString, 'g'), 'Q');
    if (text.indexOf('<<') >= 0) {
        text = text.replace(new RegExp(r.heredoc, 'gm'), (all, head, q, word, tail) =>
            /\b(bash|sh|dash|zsh|ksh|powershell|pwsh|ssh|wsl|cmd)\b/i.test(head + tail) ? all : head + '<<Q' + tail);
    }
    let reason = '';
    const sub = new RegExp(r.inner, 'g');
    let m, checked = 0;
    while ((m = sub.exec(text))) {
        const inner = m[1] || m[2] || m[3];
        if (inner && ++checked > 50) break;
        if (inner) reason = inspect(inner, r, others, depth + 1) || reason;
        if (reason === r.secret) return reason;
    }
    const tokens = text.match(new RegExp(r.token, 'g')) || [];
    if (tokens.length > 4096) return '';
    let comment = false, words = [], pipe = [];
    for (const t of tokens.concat(['\n'])) {
        if (t === '\n') comment = false;
        if (t[0] === '#') comment = true;
        if (comment) continue;
        if (!/^(?:\n|;|&&?|\|\|?)$/.test(t)) {
            words.push(t.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_, a, b) =>
                a !== undefined ? a : b.replace(/\\(["\\])/g, '$1')));
            continue;
        }
        if (words.length) pipe.push(words);
        words = [];
        if (t === '|') continue;
        let names = false;
        for (let j = pipe.length - 1; j >= 0; j--) {
            const hit = stage(pipe[j], r, others, depth, names, pipe.length > 1);
            if (hit === r.secret) return hit;
            if (hit && !reason) reason = hit;
            names = names || any(r.names, pipe[j].join(' '));
        }
        pipe = [];
    }
    return reason;
}

function actor(e, s) {
    const id = e.agent_id || '';
    if (!s.actors) s.actors = [];
    let a = s.actors.find(x => x.id === id);
    if (!a) {
        a = {id, writes: []};
        s.actors.push(a);
    }
    return a;
}

function SubagentStart(e, s) {
    actor(e, s);
}

function SubagentStop(e, s) {
    s.actors = (s.actors || []).filter(a => a.id !== e.agent_id);
}

function bypass(e, s) {
    return s.session === true || (s.turn === e.turn_id && !!e.turn_id);
}

function UserPromptSubmit(e, s) {
    if (e.agent_id) return;
    for (const a of s.actors || []) if (!a.id && a.turn !== e.turn_id) a.writes = [];
    s.turn = '';
    if ((e.source == null || ['user','composer'].includes(e.source)) && /^override (on|off)$/i.test(e.prompt.trim())) {
        s.session = /on$/i.test(e.prompt.trim());
        return {context:s.session ? 'Workflow checks paused for this session. Secret dump checks remain active.' : 'Plugin checks restored.'};
    }
    if ((e.source == null || ['user', 'composer'].indexOf(e.source) >= 0) &&
        /^override plugin$/i.test(e.prompt.trim())) {
        s.turn = e.turn_id;
        return {context: rules().text.override};
    }
}

function SessionEnd(e, s) {
    s.session = false;
    s.turn = '';
    s.actors = [];
}

function Operation(e, s) {
    if (e.op !== 'override' || e.args.length !== 1 || !/^(on|off|status)$/.test(e.args[0])) return;
    if (e.args[0] !== 'status' && (!!s.session !== (e.args[0] === 'on') || s.turn))
        return {ok:false,error:'The user must type override ' + e.args[0] + ' as a separate prompt.'};
    return {active: !!(s.session || s.turn), scope: s.session ? 'session' : s.turn ? 'turn' : null};
}

// A Bash call goes through the rules below and the secret screen (h.secret, set by the Node entry from envguard.cjs):
// a rule refusal keeps its own reason, otherwise the screen's refusal applies. The rules fail closed for Bash: an
// error while checking a command is a refusal. The audit row keeps the screen's reason without the quoted command.
const FAILED = 'agent-services note: the safety check could not process this command, so it was not run. Split it ' +
    'into shorter, simpler commands and run them one at a time; write long file contents with the file writing tool ' +
    'instead of a large heredoc. If the machine was busy, running the same command again may pass.';

function PreToolUse(e, s) {
    if (e.tool_name !== 'Bash') return preToolUse(e, s);
    let result;
    try {
        result = preToolUse(e, s);
    } catch (_) {
        result = {deny: FAILED};
    }
    if (result && result.deny) return result;
    if (typeof h.secret === 'string' && h.secret) return {deny: h.secret, audit: h.secret.split(' It matched:')[0]};
    return result;
}

function preToolUse(e, s) {
    const input = e.tool_input, r = rules(), skip = bypass(e, s);
    if (e.tool_name === 'Bash' && input.command != null && typeof input.command !== 'string') return {deny: FAILED};
    if (e.tool_name === 'Bash' && typeof input.command === 'string') {
        const others = (s.actors || []).some(a => a.id && a.id !== e.agent_id);
        const hit = inspect(input.command, r, others, 0);
        if (hit && (!skip || hit === r.secret)) return {deny: hit};
        if (skip) return;
        const a = actor(e, s);
        if (a.pre === e.tool_use_id) return;
        a.pre = e.tool_use_id;
        const cmd = input.command.trim(), now = Date.now();
        const key = matches(r.poll, cmd) ? h.hash(cmd) : '';
        a.polls = key && key === a.poll && a.turn === e.turn_id && now - a.at < 30000 ? a.polls + 1 : 1;
        a.poll = key;
        if (a.turn !== e.turn_id || now - a.at >= 120000 || /^(?:sleep|start-sleep|wait|wait-process|wait-job)\b/i.test(cmd)) {
            a.sequence = [];
            a.warned = false;
        }
        if (!/^(?:sleep|start-sleep|wait|wait-process|wait-job)\b/i.test(cmd))
            a.sequence = (a.sequence || []).concat(h.hash(cmd)).slice(-12);
        a.turn = e.turn_id;
        a.at = now;
        for (let n = 2; !a.warned && n <= 4 && a.sequence.length >= n*3; n++) {
            const tail = a.sequence.slice(-n*3);
            if (tail.some(x => x !== tail[0]) && tail.every((x,i) => x === tail[i%n])) {
                a.warned = true;
                return {context:r.text.sequence};
            }
        }
        if (a.polls === r.repeat) return {context: r.text.poll};
    } else if (!skip && e.tool_name === 'apply_patch') {
        return patch(e, s, r);
    } else if (!skip && /spawn_agent$/.test(e.tool_name) && typeof input === 'object' && !Array.isArray(input)) {
        const notes = [];
        if (typeof input.task_name !== 'string' || r.taskWords.indexOf(input.task_name.split('_')[0]) < 0) notes.push(r.text.task);
        if (input.fork_turns !== 'none') notes.push(r.text.fork);
        if (notes.length) return {context: notes.join(' ')};
    }
}

function failed(e, r) {
    const result = e.tool_response;
    if (!result) return false;
    const msg = typeof result === 'string' ? result : [result.error, result.stderr, result.output, result.message]
        .filter(x => typeof x === 'string').join('\n').trim();
    const permission = result.permission || {};
    if (result.deny != null || result.denied === true || result.decision === 'deny' ||
        permission.decision === 'deny' || permission.behavior === 'deny' ||
        result.permissionDecision === 'deny' || any(r.denied, msg.slice(0, 4096))) return false;
    const match = new RegExp(r.exit, 'i').exec(msg.trim());
    let code = result.exit_code;
    if (code == null) code = result.exitCode;
    if (code == null && match) code = Number(match[1]);
    if (code === 0 || result.success === true || result.ok === true) return false;
    if (code === 1 && e.tool_name === 'Bash' && typeof e.tool_input.command === 'string') {
        const cmd = e.tool_input.command.trim();
        if (/^(diff|cmp|fc|git diff)( |$)/i.test(cmd)) return false;
        if (matches(r.emptySearch, cmd) && !msg.trim().slice(match ? match[0].length : 0).replace(/^Output:\s*/i, '')) return false;
    }
    return (typeof code === 'number' && code !== 0) || result.success === false || result.ok === false ||
        result.status === 'failed' || result.isError === true ||
        result.is_error === true || !!result.error || /^(error|failed|failure|refused)[.!]?$/i.test(msg.trim());
}

function PostToolUse(e, s) {
    if (bypass(e, s)) return;
    const a = actor(e, s);
    if (a.post === e.tool_use_id) return;
    a.post = e.tool_use_id;
    const r = rules();
    if (!failed(e, r)) {
        a.failures = 0;
        return;
    }
    if (e.tool_name === 'Bash' && typeof e.tool_input.command === 'string') {
        const key = h.hash(e.tool_input.command.trim());
        a.failures = key === a.last && a.failedTurn === e.turn_id ? a.failures + 1 : 1;
        a.failedTurn = e.turn_id;
        a.last = key;
        if (a.failures === r.repeat) return {context: r.text.repeat};
    }
    if (!s.hints) s.hints = [];
    if (s.hints.indexOf(e.tool_name) < 0) {
        s.hints.push(e.tool_name);
        return {context: r.text.failure};
    }
}

function relative(file, cwd) {
    let root = cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    let path = file.replace(/\\/g, '/');
    if (/^[a-z]:\//i.test(root)) {
        root = root.toLowerCase();
        path = path.toLowerCase().replace(/^\/(?:mnt\/)?([a-z])\//, '$1:/');
    }
    if (path.indexOf(root) === 0) path = path.slice(root.length);
    if (/^(\/|[a-z]:)|[\x00-\x1f]/i.test(path)) return '';
    const parts = [];
    for (const segment of path.split('/')) {
        if (segment === '..') {
            if (!parts.length) return '';
            parts.pop();
        } else if (segment && segment !== '.') parts.push(segment);
    }
    return parts.join('/');
}

function projectFile(cwd, rel) {
    if (/^[\\/]{2}/.test(cwd) || /[:*?]|[ .](?:\/|$)/.test(rel)) return '';
    try {
        let dir = cwd;
        const parts = rel.split('/');
        const name = parts.pop();
        for (const part of parts) {
            dir = h.path(dir, part);
            // h.regular covers the leaf only. Do not follow links in intermediate directories.
            if (typeof process !== 'undefined') {
                const fs = process.getBuiltinModule ? process.getBuiltinModule('fs') : process.mainModule.require('fs');
                if (!fs.lstatSync(dir).isDirectory()) return '';
            } else if (typeof ObjC !== 'undefined') {
                const attrs = $.NSFileManager.defaultManager.attributesOfItemAtPathError(dir, null);
                if (ObjC.unwrap(attrs.fileType) !== ObjC.unwrap($.NSFileTypeDirectory)) return '';
            } else return '';
        }
        const file = h.path(dir, name);
        if (h.regular(file, 262144)) return h.read(file).replace(/^\ufeff/, '');
    } catch (_) {}
    return '';
}

// Match a project glob as a set of reachable path offsets. Project data never becomes a regex.
function globMatch(pattern, path) {
    const g = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    path = path.toLowerCase();
    if (!g || g.length > 300 || path.length > 1024) return false;
    const reachable = [true];
    for (let i = 0; i < g.length; i++) {
        const c = g[i];
        if (c !== '*') {
            for (let j = path.length; j > 0; j--) {
                reachable[j] = reachable[j - 1] && (c === '?' ? path[j - 1] !== '/' : path[j - 1] === c);
            }
            reachable[0] = false;
        } else {
            const deep = g[i + 1] === '*';
            if (deep) i++;
            const dirs = deep && g[i + 1] === '/';
            if (dirs) i++;
            let open = false;
            for (let j = 1; j <= path.length; j++) {
                open = (open || reachable[j - 1]) && (deep || path[j - 1] !== '/');
                if (open && (!dirs || path[j - 1] === '/')) reachable[j] = true;
            }
        }
    }
    return !!reachable[path.length];
}

function testLocks(cwd) {
    try {
        const json = JSON.parse(projectFile(cwd, '.agent/test-lock.json'));
        const items = Array.isArray(json) ? json : json.locked;
        return Array.isArray(items) ? items.filter(g => typeof g === 'string' && g.trim()).slice(0, 200) : [];
    } catch (_) {
        return [];
    }
}

function patch(e, s, r) {
    const input = e.tool_input;
    const body = typeof input === 'string' ? input : input.command || input.patch || input.input;
    if (typeof body !== 'string' || !/^\s*\*\*\* Begin Patch\r?\n/.test(body) || !/\n\*\*\* End Patch\s*$/.test(body)) return;
    const headers = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\r\n]+)\r?$/gm;
    const files = [];
    let m;
    while ((m = headers.exec(body))) {
        const rel = relative(m[1].trim(), e.cwd);
        if (rel) files.push(rel);
        if (files.length > 200) return;
    }
    if (!files.length) return;
    const a = actor(e, s), locks = a.id ? testLocks(e.cwd) : [];
    if (!s.authors) s.authors = {};
    const pending = [];
    let overlap = false;
    for (const file of files) {
        if (matches(r.demand.file, file)) {
            const head = projectFile(e.cwd, file).split(/\r?\n/, r.demand.head_lines).join('\n');
            if (matches(r.demand.locked, head) && !matches(r.demand.draft, head)) return {deny: r.text.demand};
        }
        const id = h.hash(h.path(e.cwd, file).replace(/\\/g, '/'));
        const author = s.authors[id];
        if (a.id && ((author != null && author !== a.id) || locks.some(g => globMatch(g, file)))) return {deny: r.text.test};
        if (s.actors.some(other => other !== a && other.writes.indexOf(id) >= 0)) overlap = true;
        pending.push({id, test: any(r.testPaths, '/' + file)});
    }
    for (const item of pending) {
        if (item.test && (!a.id || s.authors[item.id] == null)) s.authors[item.id] = a.id;
        if (a.writes.indexOf(item.id) < 0) a.writes.push(item.id);
    }
    a.writes = a.writes.slice(-200);
    if (overlap) return {context: r.text.overlap};
}
