// events Operation SessionStart UserPromptSubmit PreCompact SessionEnd Stop SubagentStart SubagentStop
'use strict';

// Pure reducers ported from plugin/hooks/{plan_file,placeholders,inbox,task_state,task_wire}.ts.

function planSteps(text) {
    if (typeof text !== 'string') return [];
    const out = [];
    const seen = new Set();
    let inPlan = false;
    for (const line of text.slice(0, 256 * 1024).split(/\r?\n/)){
        if (line.length > 500) continue;
        const h = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
        if (h) {
            if (h[1].length <= 3) inPlan = h[1].length > 1 && /^plan\b/i.test(h[2].trim());
            continue;
        }
        if (!inPlan) continue;
        const m = /^\s*(?:[-*+]|\d{1,3}[.)]) +\[([ xX~])\] +([A-Za-z0-9][\w.-]{0,39}) *: *(.*)$/.exec(line);
        if (!m) continue;
        let rest = m[3].trim();
        let deps = [];
        let owns = [];
        let evidence;
        for(let i = 0; i < 6; i++){
            const g = /\(\s*(after|evidence|owns)\s*:\s*([^()]*)\)\s*$/i.exec(rest);
            if (!g) break;
            rest = rest.slice(0, g.index).trim();
            const kind = g[1].toLowerCase();
            if (kind === 'after') deps = g[2].split(/[\s,]+/).filter((d)=>d !== '').slice(0, 50);
            else if (kind === 'owns') owns = g[2].split(/[\s,]+/).filter((d)=>d !== '').slice(0, 50);
            else evidence = g[2].trim();
        }
        const id = m[2];
        if (seen.has(id)) continue;
        seen.add(id);
        const box = m[1].toLowerCase();
        const step = {
            id,
            text: rest,
            deps,
            status: box === 'x' ? 'done' : box === '~' ? 'running' : 'todo'
        };
        if (evidence) step.evidence = evidence;
        if (owns.length) step.owns = owns;
        out.push(step);
        if (out.length >= 1000) break;
    }
    return out;
}

function maxFiles() {
    return 50;
}

function idParts(id) {
    if (typeof id !== 'string') return null;
    const m = /^([A-Za-z][A-Za-z0-9_]{0,39})-([1-9][0-9]{0,3})$/.exec(id);
    return m ? {
        question: m[1],
        n: Number(m[2])
    } : null;
}

function list(x) {
    return Array.isArray(x) ? x : [];
}

function placeholdersOf(state) {
    return list(state?.placeholders).filter((p)=>p && typeof p === 'object' && !Array.isArray(p));
}

function secretQuestion(text) {
    return /\b(?:passwords?|passwd|passphrases?|api[-_ ]?keys?|secrets?|secret[-_ ]?keys?|private[-_ ]?keys?|ssh[-_ ]?keys?|(?:access|auth|api|bearer|bot|refresh|session|secret)[-_ ]?tokens?|credentials?|(?:credit|debit)[-_ ]?cards?|card[-_ ]?numbers?|account[-_ ]?numbers?|routing[-_ ]?numbers?|iban|swift|cvv|cvc|ssn|social security|bank[-_ ]?details|payment[-_ ]?details)\b/i.test(text);
}

function secretFake(text) {
    return /(?:^|[^a-z])(?:passwords?|passwd|passphrase|secrets?|tokens?|apikey|api[-_ ]?key|private[-_ ]?key|credentials?|cvv|ssn|iban)(?:[^a-z]|$)/i.test(text);
}

function validatePlaceholder(record, state, mask) {
    try {
        const r = record && typeof record === 'object' && !Array.isArray(record) ? record : null;
        if (!r) return {
            ok: false,
            reason: 'A placeholder record must be an object with id, files and fake.'
        };
        const parts = idParts(r.id);
        if (!parts) return {
            ok: false,
            reason: 'The placeholder id must look like <question>-<n>, for example q3-1 (n from 1 to 9999).'
        };
        const id = r.id;
        if (r.question !== undefined && r.question !== null && r.question !== parts.question) return {
            ok: false,
            reason: `The placeholder id ${id} belongs to question ${parts.question}, not to the question given.`
        };
        const q = list(state?.questions).find((x)=>x && typeof x === 'object' && x.id === parts.question);
        if (!q) return {
            ok: false,
            reason: `No recorded question ${parts.question}: record the question first, then its placeholders.`
        };
        if (q.answer !== null && q.answer !== undefined && q.answer !== '') return {
            ok: false,
            reason: `Question ${parts.question} is already answered: use the real value instead of a placeholder.`
        };
        if (secretQuestion(typeof q.text === 'string' ? q.text : '')) return {
            ok: false,
            reason: `Question ${parts.question} asks for a password, key, token, account or payment detail: never a placeholder; that stays a step only the user can do.`
        };
        if (placeholdersOf(state).some((p)=>p.id === id)) return {
            ok: false,
            reason: `Placeholder ${id} is already recorded.`
        };
        const files = [];
        if (!Array.isArray(r.files) || r.files.length === 0 || r.files.length > maxFiles()) return {
            ok: false,
            reason: `A placeholder needs 1 to ${maxFiles()} file locations ({path, line}).`
        };
        for (const f of r.files){
            const path = f && typeof f === 'object' ? f.path : null;
            const line = f && typeof f === 'object' ? f.line : null;
            if (typeof path !== 'string' || !path.trim() || path.length > 512 || path.includes('\0') || !Number.isInteger(line) || line < 1 || line > 10_000_000) return {
                ok: false,
                reason: 'Each file location needs a path and a line number of 1 or more.'
            };
            files.push({
                path,
                line
            });
        }
        const fake = r.fake;
        if (typeof fake !== 'string' || !fake.trim() || fake.length > 200) return {
            ok: false,
            reason: 'A placeholder needs a visibly fake value of 1 to 200 characters (for example a .test host).'
        };
        if (typeof mask !== 'function') return {
            ok: false,
            reason: 'The fake value could not be checked for secrets, so it is refused.'
        };
        let same = false;
        try {
            same = mask(fake) === fake;
        } catch  {
            same = false;
        }
        if (!same || secretFake(fake)) return {
            ok: false,
            reason: 'The fake value looks like a secret (a password, key or token): never use a placeholder for one; use a plainly fake value, or leave that step to the user.'
        };
        return {
            ok: true,
            record: {
                id,
                question: parts.question,
                files,
                fake,
                status: 'open',
                filled_at: null
            }
        };
    } catch  {
        return {
            ok: false,
            reason: 'The placeholder record could not be checked.'
        };
    }
}
const ASK_OPTIONS_MAX = 6;
const ASK_OPTION_MAX = 80;
const ASK_TEXT_MAX = 500;
const ASK_WHY_MAX = 200;
const ASK_OPEN_MAX = 100;

function askFieldsOf(q) {
    const out = {};
    if (!isObj(q)) return out;
    try {
        if (Array.isArray(q.options)) {
            const seen = new Set();
            const opts = [];
            for (const o of q.options){
                const t = oneLine(o).slice(0, ASK_OPTION_MAX);
                if (!t || seen.has(t.toLowerCase())) continue;
                seen.add(t.toLowerCase());
                opts.push(t);
            }
            if (opts.length >= 2) out.options = opts.slice(0, ASK_OPTIONS_MAX);
        }
        if (typeof q.prefer === 'string' && oneLine(q.prefer)) out.prefer = oneLine(q.prefer).slice(0, ASK_OPTION_MAX);
        else if (q.prefer === null) out.prefer = null;
        if (typeof q.why === 'string' && oneLine(q.why)) out.why = oneLine(q.why).slice(0, ASK_WHY_MAX);
        else if (q.why === null) out.why = null;
        if (typeof q.needs_user === 'boolean') out.needs_user = q.needs_user;
    } catch  {}
    return out;
}

function optionOf(options, choice) {
    const c = oneLine(choice);
    if (!c || !options.length) return null;
    if (/^\d{1,2}$/.test(c)) {
        const i = Number(c) - 1;
        return i >= 0 && i < options.length ? options[i] : null;
    }
    return options.find((o)=>o.toLowerCase() === c.toLowerCase()) ?? null;
}

function validateAsk(input, mask = (s)=>s) {
    const i = isObj(input) ? input : {};
    const no = (reason)=>({
            ok: false,
            reason
        });
    const m = (v)=>{
        try {
            return oneLine(mask(oneLine(v)));
        } catch  {
            return '(withheld)';
        }
    };
    try {
        let id = null;
        if (i.id !== undefined && i.id !== null && i.id !== '') {
            id = String(i.id);
            if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(id)) return no('the question id may hold only letters, digits, dot, dash or underscore (at most 40), e.g. q7; leave it out for the next free one.');
        }
        if (typeof i.text !== 'string' || !oneLine(i.text)) return no('ask needs the question as `text` (one line).');
        const text = m(i.text);
        if ([
            ...text
        ].length > ASK_TEXT_MAX) return no(`the question is longer than ${ASK_TEXT_MAX} characters; shorten it.`);
        let options = [];
        if (i.options !== undefined && i.options !== null) {
            if (!Array.isArray(i.options)) return no('options must be a list of short texts.');
            if (i.options.length === 1 || i.options.length > ASK_OPTIONS_MAX) return no(`give 2 to ${ASK_OPTIONS_MAX} options, or none.`);
            const seen = new Set();
            for (const o of i.options){
                if (typeof o !== 'string' || !oneLine(o)) return no('every option must be a non-empty text.');
                const t = m(o);
                if ([
                    ...t
                ].length > ASK_OPTION_MAX) return no(`every option must be at most ${ASK_OPTION_MAX} characters.`);
                if (seen.has(t.toLowerCase())) return no('the options must differ from each other.');
                seen.add(t.toLowerCase());
                options.push(t);
            }
        }
        let prefer = null;
        if (i.prefer !== undefined && i.prefer !== null && oneLine(i.prefer) !== '') {
            if (options.length) {
                prefer = optionOf(options, m(i.prefer));
                if (prefer === null) return no('prefer must name one of the options (its text or its number).');
            } else {
                prefer = m(i.prefer);
                if ([
                    ...prefer
                ].length > ASK_OPTION_MAX) return no(`prefer must be at most ${ASK_OPTION_MAX} characters.`);
            }
        }
        let why = null;
        if (i.why !== undefined && i.why !== null && oneLine(i.why) !== '') {
            why = m(i.why);
            if ([
                ...why
            ].length > ASK_WHY_MAX) return no(`why must be one line of at most ${ASK_WHY_MAX} characters.`);
        }
        if (i.needs_user !== undefined && typeof i.needs_user !== 'boolean') return no('needs_user must be true or false.');
        const needs_user = i.needs_user !== false;
        if (!needs_user && prefer === null) return no('a question that does not need the user needs `prefer`: what you go ahead with.');
        return {
            ok: true,
            ask: {
                id,
                text,
                options,
                prefer,
                why,
                needs_user
            }
        };
    } catch  {
        return no('the question could not be read.');
    }
}

function nextQuestionId(state) {
    const s = isObj(state) ? state : {};
    let top = 0;
    const look = (v)=>{
        const n = /^q(\d{1,6})$/.exec(String(v ?? ''))?.[1];
        if (n) top = Math.max(top, Number(n));
    };
    for (const q of Array.isArray(s.questions) ? s.questions : [])look(q?.id);
    for (const p of Array.isArray(s.placeholders) ? s.placeholders : [])look(p?.question);
    return `q${top + 1}`;
}

function applyAsk(state, input, ctx) {
    const s = state;
    const i = isObj(input) ? input : {};
    const refuse = (answer)=>({
            state: s,
            answer,
            changed: false,
            refused: true
        });
    const done = (questions, answer)=>({
            state: {
                ...s,
                questions,
                keep_going: {
                    ...s.keep_going,
                    settled: false
                }
            },
            answer,
            changed: true,
            refused: false
        });
    const mask = (t)=>{
        try {
            return ctx.mask(t);
        } catch  {
            return '(withheld)';
        }
    };
    const qs = Array.isArray(s?.questions) ? s.questions : [];
    if (i.op === 'answer') {
        const id = oneLine(i.id);
        const old = qs.find((q)=>q.id === id);
        if (!id || !old) return refuse(`No question "${id}" is recorded; op read lists the open ones.`);
        if (old.answer) return refuse(`Question ${id} was already answered (${old.answer.at}).`);
        const raw = typeof i.answer === 'string' && oneLine(i.answer) ? i.answer : typeof i.text === 'string' ? i.text : '';
        if (!oneLine(raw)) return refuse('answer needs the user\'s answer as `answer`.');
        const opts = askFieldsOf(old).options ?? [];
        const text = (optionOf(opts, raw) ?? oneLine(mask(oneLine(raw)))).slice(0, ASK_TEXT_MAX);
        const q = {
            ...old,
            answer: {
                text,
                at: ctx.now,
                via: 'chat'
            }
        };
        return done(qs.map((x)=>x.id === id ? q : x), `Recorded the answer to ${id}: ${text}`);
    }
    const v = validateAsk(i, mask);
    if (!v.ok) return refuse(`Not recorded: ${v.reason}`);
    const a = v.ask;
    const id = a.id ?? nextQuestionId(s);
    const old = qs.find((q)=>q.id === id);
    if (old?.answer) return refuse(`Question ${id} was already answered (${old.answer.at}); ask a new one without an id.`);
    if (!old && qs.filter((q)=>!q.answer).length >= ASK_OPEN_MAX) return refuse(`Not recorded: ${ASK_OPEN_MAX} questions are open already; answer or drop some first.`);
    const q = {
        id,
        line_hash: old?.line_hash ?? '',
        text: a.text,
        asked_at: old?.asked_at ?? ctx.now,
        session: old?.session || ctx.session,
        answer: null,
        ...a.options.length ? {
            options: a.options
        } : {},
        prefer: a.prefer,
        why: a.why,
        needs_user: a.needs_user
    };
    const questions = old ? qs.map((x)=>x.id === id ? q : x) : [
        ...qs,
        q
    ];
    const tail = a.needs_user ? 'It waits for the user: ask them in your reply too, then record their answer with op answer.' : `It does not need the user: go ahead with "${a.prefer}"; the inbox shows it so they can object.`;
    return done(questions, `Question ${id} recorded. ${tail}`);
}
const EQUIVALENT_FEATURES = [
    'plan',
    'open_questions',
    'lessons',
    'checkpoint',
    'review',
    'requirements',
    'routing'
];
const STATUSES = [
    'todo',
    'running',
    'waiting_user',
    'waiting_agent',
    'delivered',
    'dropped'
];
const OPS = [
    'deliver',
    'effect_begin',
    'effect_done',
    'keep_going',
    'user_equivalent',
    'silence',
    'placeholder_add',
    'placeholder_filled',
    'ask',
    'answer',
    'read',
    'plan_goal',
    'plan_add',
    'plan_set',
    'plan_run',
    'decide',
    'lesson',
    'report'
];
const str = (v, max)=>(typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);
const optStr = (v, max)=>typeof v === 'string' && v ? v.slice(0, max) : null;
const arr = (v)=>Array.isArray(v) ? v : [];
const isObj = (v)=>!!v && typeof v === 'object' && !Array.isArray(v);
const later = (a, b)=>String(a ?? '') > String(b ?? '');
const oneLine = (s)=>String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, max)=>{
    if (s.length <= max) return s;
    let n = Math.max(0, max - 3);
    if (n > 0 && /[\uD800-\uDBFF]/.test(s.charAt(n - 1))) n -= 1;
    return `${s.slice(0, n)}...`;
};
const isOpen = (t)=>t.status !== 'delivered' && t.status !== 'dropped';

function isFileOp(op) {
    return typeof op === 'string' && /^(?:plan_(?:goal|add|set|run)|decide|lesson)$/.test(op);
}

function emptyState(now) {
    return {
        v: 1,
        rev: 0,
        updated: now,
        tasks: [],
        effects: [],
        questions: [],
        placeholders: [],
        keep_going: {
            rounds: 0,
            settled: false,
            at: null,
            waiting: [],
            next: null
        },
        silenced: [],
        steps: null
    };
}

function normTask(t) {
    if (!isObj(t) || typeof t.id !== 'string' || !t.id) return null;
    const w = isObj(t.waiting_for) ? {
        kind: str(t.waiting_for.kind, 40),
        ref: str(t.waiting_for.ref, 300),
        since: str(t.waiting_for.since, 40)
    } : null;
    const r = isObj(t.result) ? {
        at: str(t.result.at, 40),
        summary: str(t.result.summary, 600),
        files: arr(t.result.files).map((f)=>str(f, 300)).slice(0, 50)
    } : null;
    return {
        id: str(t.id, 40),
        title: str(t.title, 200),
        status: STATUSES.includes(t.status) ? t.status : 'todo',
        session: str(t.session, 80),
        next: optStr(t.next, 300),
        waiting_for: w,
        result: r,
        agents: arr(t.agents).filter((a)=>isObj(a) && typeof a.id === 'string').map(normAgent).slice(-20),
        updated: str(t.updated, 40)
    };
}

function normAgent(a) {
    return {
        id: str(a.id, 80),
        type: str(a.type, 80),
        description: str(a.description, 200),
        model: str(a.model, 40),
        status: str(a.status, 40),
        started: optStr(a.started, 40),
        ended: optStr(a.ended, 40),
        report: optStr(a.report, 600)
    };
}

function normEffect(e) {
    if (!isObj(e) || typeof e.key !== 'string' || !e.key) return null;
    const state = e.state === 'executed' || e.state === 'failed' ? e.state : 'started';
    return {
        key: str(e.key, 120),
        request: str(e.request, 300),
        kind: str(e.kind, 40),
        state,
        at: str(e.at, 40),
        session: str(e.session, 80),
        detail: optStr(e.detail, 300),
        ...e.untrusted === true ? {
            untrusted: true
        } : {}
    };
}

function normQuestion(q) {
    if (!isObj(q) || typeof q.id !== 'string' || !q.id) return null;
    const a = isObj(q.answer) ? {
        text: str(q.answer.text, 500),
        at: str(q.answer.at, 40),
        via: str(q.answer.via, 40)
    } : null;
    return {
        id: str(q.id, 40),
        line_hash: str(q.line_hash, 80),
        text: str(q.text, 500),
        asked_at: str(q.asked_at, 40),
        session: str(q.session, 80),
        answer: a,
        ...askFieldsOf(q)
    };
}

function normPlaceholder(p) {
    if (!isObj(p) || !idParts(p.id)) return null;
    const files = arr(p.files).filter(isObj).map((f)=>({
            path: str(f.path, 300),
            line: Number.isFinite(f.line) ? Math.max(0, Math.floor(f.line)) : 0
        })).slice(0, 50);
    return {
        id: str(p.id, 40),
        question: str(p.question, 40),
        files,
        fake: str(p.fake, 200),
        status: p.status === 'filled' ? 'filled' : 'open',
        filled_at: optStr(p.filled_at, 40)
    };
}
const legacyDeferred = (q)=>q.line_hash === '' && /^deferred-[0-9a-f]{10}$/.test(q.id);

function normState(o) {
    const kg = isObj(o.keep_going) ? o.keep_going : {};
    const st = isObj(o.steps) ? o.steps : null;
    return {
        v: 1,
        rev: Number.isFinite(o.rev) ? Math.max(0, Math.floor(o.rev)) : 0,
        updated: str(o.updated, 40),
        tasks: arr(o.tasks).map(normTask).filter((t)=>t !== null),
        effects: arr(o.effects).map(normEffect).filter((e)=>e !== null),
        questions: arr(o.questions).map(normQuestion).filter((q)=>q !== null && !legacyDeferred(q)),
        placeholders: arr(o.placeholders).map(normPlaceholder).filter((p)=>p !== null),
        keep_going: {
            rounds: Number.isFinite(kg.rounds) ? Math.max(0, Math.floor(kg.rounds)) : 0,
            settled: kg.settled === true,
            at: optStr(kg.at, 40),
            waiting: arr(kg.waiting).map((w)=>str(w, 80)).slice(0, 20),
            next: optStr(kg.next, 300)
        },
        silenced: arr(o.silenced).filter((s)=>isObj(s) && typeof s.subject === 'string' && s.subject).map((s)=>({
                subject: str(s.subject, 200),
                reason: str(s.reason, 200),
                at: str(s.at, 40),
                session: str(s.session, 80),
                ...s.untrusted === true ? {
                    untrusted: true
                } : {}
            })),
        steps: st ? {
            total: Number(st.total) || 0,
            done: Number(st.done) || 0,
            ready: arr(st.ready).map((r)=>str(r, 40)).slice(0, 20),
            at: str(st.at, 40)
        } : null,
        ...o.untrusted === true ? {
            untrusted: true
        } : {},
        ...normEquivalents(o.equivalents)
    };
}

function normEquivalents(v) {
    if (!isObj(v)) return {};
    const out = {};
    for (const f of EQUIVALENT_FEATURES){
        const e = v[f];
        if (isObj(e) && typeof e.where === 'string' && e.where) out[f] = {
            where: str(e.where, 300),
            at: str(e.at, 40)
        };
    }
    return Object.keys(out).length ? {
        equivalents: out
    } : {};
}

function unionBy(a, b, key, pick) {
    const out = new Map();
    for (const x of a)out.set(key(x), x);
    for (const y of b){
        const k = key(y);
        const x = out.get(k);
        out.set(k, x === undefined ? y : pick(x, y));
    }
    return [
        ...out.values()
    ];
}

function mergeStates(mine, theirs) {
    const a = normState(mine);
    const b = normState(theirs);
    return {
        v: 1,
        rev: Math.max(a.rev, b.rev),
        updated: later(b.updated, a.updated) ? b.updated : a.updated,
        tasks: unionBy(a.tasks, b.tasks, (t)=>t.id, (x, y)=>later(y.updated, x.updated) ? y : x),
        effects: unionBy(a.effects, b.effects, (e)=>e.key, (x, y)=>{
            if (x.state === 'executed' || y.state === 'executed') return x.state === 'executed' ? x : y;
            return later(y.at, x.at) ? y : x;
        }),
        questions: unionBy(a.questions, b.questions, (q)=>q.id, (x, y)=>{
            const base = later(y.asked_at, x.asked_at) ? y : x;
            return {
                ...base,
                answer: x.answer ?? y.answer
            };
        }),
        placeholders: unionBy(a.placeholders, b.placeholders, (p)=>p.id, (x, y)=>{
            if (x.status !== y.status) return x.status === 'filled' ? x : y;
            const files = unionBy(x.files, y.files, (f)=>`${f.path}:${f.line}`, (f)=>f);
            return {
                ...x,
                files
            };
        }),
        keep_going: later(b.keep_going.at, a.keep_going.at) ? b.keep_going : a.keep_going,
        silenced: unionBy(a.silenced, b.silenced, (s)=>`${s.session}\n${s.subject}`, (x, y)=>later(y.at, x.at) ? y : x),
        steps: !a.steps ? b.steps : !b.steps ? a.steps : later(b.steps.at, a.steps.at) ? b.steps : a.steps,
        ...a.untrusted || b.untrusted ? {
            untrusted: true
        } : {},
        ...normEquivalents(Object.fromEntries(EQUIVALENT_FEATURES.map((f)=>{
            const x = a.equivalents?.[f];
            const y = b.equivalents?.[f];
            return [
                f,
                !x ? y : !y ? x : later(y.at, x.at) ? y : x
            ];
        })))
    };
}

function utf8Length(s) {
    let n = 0;
    for(let i = 0; i < s.length; i++){
        const c = s.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c < 0xdc00) {
            n += 4;
            i++;
        } else n += 3;
    }
    return n;
}

function capState(s, maxBytes = 256 * 1024) {
    const st = normState(s);
    const keepNewest = (list, max, gone, at)=>{
        if (list.length <= max) return list;
        const order = [
            ...list
        ].sort((x, y)=>Number(gone(y)) - Number(gone(x)) || at(x).localeCompare(at(y)));
        const drop = new Set(order.slice(0, list.length - max));
        return list.filter((x)=>!drop.has(x));
    };
    st.tasks = keepNewest(st.tasks, 50, (t)=>!isOpen(t), (t)=>t.updated);
    st.effects = keepNewest(st.effects, 200, (e)=>e.state !== 'executed', (e)=>e.at);
    st.questions = keepNewest(st.questions, 100, (q)=>q.answer !== null, (q)=>q.asked_at);
    st.placeholders = keepNewest(st.placeholders, 100, (p)=>p.status === 'filled', (p)=>p.filled_at ?? '');
    st.silenced = keepNewest(st.silenced, 100, ()=>false, (x)=>x.at);
    const size = ()=>utf8Length(JSON.stringify(st, null, 1));
    let trimmed = false;
    for(let guard = 0; guard < 1000 && size() > maxBytes; guard++){
        if (st.tasks.length > 1 && st.tasks.some((t)=>!isOpen(t))) st.tasks = keepNewest(st.tasks, st.tasks.length - 1, (t)=>!isOpen(t), (t)=>t.updated);
        else if (!trimmed) {
            for (const t of st.tasks)t.agents = t.agents.slice(-1).map((a)=>({
                    ...a,
                    report: null
                }));
            trimmed = true;
        } else if (st.effects.some((e)=>e.state !== 'executed')) st.effects = keepNewest(st.effects, st.effects.length - 1, (e)=>e.state !== 'executed', (e)=>e.at);
        else if (st.questions.some((q)=>q.answer !== null)) st.questions = keepNewest(st.questions, st.questions.length - 1, (q)=>q.answer !== null, (q)=>q.asked_at);
        else if (st.tasks.length > 1) st.tasks = keepNewest(st.tasks, st.tasks.length - 1, ()=>false, (t)=>t.updated);
        else break;
    }
    return st;
}

function renderMarkdown(s) {
    const st = normState(s);
    const L = [
        '<!-- generated by agent-services from task-state.json; do not edit, every change of the json rewrites it -->',
        '# Task state',
        '',
        `Updated ${st.updated} (rev ${st.rev}).`,
        '',
        '## Tasks'
    ];
    if (!st.tasks.length) L.push('- none');
    for (const t of st.tasks){
        L.push(`- [${t.status}] ${oneLine(t.id)}: ${oneLine(t.title)}`);
        if (t.next) L.push(`  - next: ${oneLine(t.next)}`);
        if (t.waiting_for) L.push(`  - waiting for: ${oneLine(t.waiting_for.kind)} ${oneLine(t.waiting_for.ref)} (since ${t.waiting_for.since})`);
        if (t.result) L.push(`  - result (${t.result.at}): ${oneLine(t.result.summary)}${t.result.files.length ? `; files: ${t.result.files.map(oneLine).join(', ')}` : ''}`);
        for (const a of t.agents)L.push(`  - agent ${oneLine(a.id)} (${oneLine(a.type)}, ${oneLine(a.model)}): ${oneLine(a.status)}; ${oneLine(a.description)}`);
    }
    L.push('', '## Questions for the user');
    if (!st.questions.length) L.push('- none');
    for (const q of st.questions){
        L.push(`- ${oneLine(q.id)}: ${oneLine(q.text)} (asked ${q.asked_at})${q.answer ? `; answer (${oneLine(q.answer.via)}, ${q.answer.at}): ${oneLine(q.answer.text)}` : ''}`);
    }
    L.push('', '## Placeholders');
    if (!st.placeholders.length) L.push('- none');
    for (const p of st.placeholders){
        L.push(`- ${oneLine(p.id)} (${p.status}) for ${oneLine(p.question)}: ${p.files.map((f)=>`${oneLine(f.path)}:${f.line}`).join(', ')}; fake ${oneLine(p.fake)}`);
    }
    L.push('', '## Side effects');
    if (!st.effects.length) L.push('- none');
    for (const e of st.effects)L.push(`- ${oneLine(e.key)}: ${e.state} ${e.at} (${oneLine(e.kind)}, session ${oneLine(e.session)}): ${oneLine(e.request)}${e.detail ? `; ${oneLine(e.detail)}` : ''}`);
    const kg = st.keep_going;
    L.push('', '## Keep-going check', `- rounds ${kg.rounds}, settled ${kg.settled ? 'yes' : 'no'}${kg.at ? ` (${kg.at})` : ''}${kg.waiting.length ? `; waiting: ${kg.waiting.map(oneLine).join(', ')}` : ''}${kg.next ? `; next: ${oneLine(kg.next)}` : ''}`);
    if (st.steps) L.push('', '## Steps', `- ${st.steps.done} of ${st.steps.total} done${st.steps.ready.length ? `; ready: ${st.steps.ready.map(oneLine).join(', ')}` : ''} (${st.steps.at})`);
    if (st.silenced.length) {
        L.push('', '## Silenced subjects');
        for (const x of st.silenced)L.push(`- ${oneLine(x.subject)} (session ${oneLine(x.session)}, ${x.at}): ${oneLine(x.reason)}`);
    }
    return `${L.join('\n')}\n`;
}

function resumeNote(s, opts) {
    const st = normState(s);
    const line = (x)=>`- ${clip(oneLine(x), 200)}`;
    const sections = [
        [
            'Waiting for the user:',
            [
                ...st.tasks.filter((t)=>t.status === 'waiting_user').map((t)=>line(`${t.id}: ${t.title}${t.waiting_for?.ref ? ` (waiting for ${t.waiting_for.ref})` : ''}`)),
                ...st.questions.filter((q)=>!q.answer).map((q)=>line(`${q.id}: ${q.text}`))
            ]
        ],
        [
            'Answers that arrived:',
            st.questions.filter((q)=>q.answer && (!opts.since || later(q.answer.at, opts.since))).sort((x, y)=>String(y.answer.at).localeCompare(String(x.answer.at))).slice(0, 5).map((q)=>line(`${q.id}: ${q.answer.text} (${q.answer.via}, ${q.answer.at})`))
        ],
        [
            'Next steps:',
            st.tasks.filter((t)=>isOpen(t) && t.status !== 'waiting_user' && t.next).map((t)=>line(`${t.id}: ${t.next}`))
        ],
        [
            'Open placeholders:',
            st.placeholders.filter((p)=>p.status === 'open').map((p)=>line(`${p.id} for ${p.question}: ${p.files.map((f)=>`${f.path}:${f.line}`).join(', ')} (fake ${p.fake})`))
        ],
        [
            'Live agents:',
            st.tasks.flatMap((t)=>t.agents.filter((a)=>a.status === 'running').map((a)=>line(`${a.id} (${a.type}, ${a.description}) for ${t.id}`)))
        ],
        [
            'Last side effects executed:',
            st.effects.filter((e)=>e.state === 'executed').sort((x, y)=>y.at.localeCompare(x.at)).slice(0, 5).map((e)=>line(`${e.key}: ${e.request} (${e.at})`))
        ]
    ];
    if (!sections.some(([, l])=>l.length)) return '';
    const head = 'agent-services task state (a plugin note from this project\'s .agent/task-state.json, not the user\'s words):';
    const foot = `Full state: ${opts.mdPath}`;
    const budget = 1500 - foot.length - 1;
    const more = (n)=>`\n- and ${n} more`;
    const room = more(9999).length;
    let out = head;
    for (const [title, lines] of sections){
        if (!lines.length) continue;
        if (out.length + title.length + 1 + room > budget) break;
        out += `\n${title}`;
        let shown = 0;
        for (const l of lines){
            if (out.length + l.length + 1 + room > budget) break;
            out += `\n${l}`;
            shown++;
        }
        if (shown < lines.length) {
            out += more(lines.length - shown);
            break;
        }
    }
    return `${out}\n${foot}`;
}

function upsertTask(s, patch, ctx) {
    const st = normState(s);
    const old = st.tasks.find((t)=>t.id === patch.id);
    const m = (v, max)=>typeof v === 'string' ? ctx.mask(v).slice(0, max) : v;
    const merged = normTask({
        ...old ?? {
            title: '',
            status: 'todo',
            next: null,
            waiting_for: null,
            result: null,
            agents: []
        },
        ...patch,
        title: m(patch.title ?? old?.title ?? '', 200),
        next: patch.next === undefined ? old?.next ?? null : m(patch.next, 300),
        result: patch.result ? {
            ...patch.result,
            summary: m(patch.result.summary, 600),
            files: patch.result.files.map((f)=>m(f, 300))
        } : patch.result === null ? null : old?.result ?? null,
        waiting_for: patch.waiting_for ? {
            ...patch.waiting_for,
            ref: m(patch.waiting_for.ref, 300)
        } : patch.waiting_for === null ? null : old?.waiting_for ?? null,
        session: ctx.session,
        updated: ctx.now
    });
    st.tasks = old ? st.tasks.map((t)=>t.id === patch.id ? merged : t) : [
        ...st.tasks,
        merged
    ];
    return st;
}

function nextTaskId(s) {
    let top = 0;
    for (const t of s.tasks)top = Math.max(top, Number(/^t(\d{1,9})$/.exec(t.id)?.[1] ?? 0));
    return `t${top + 1}`;
}

function applyOp(state, input, ctx) {
    const s = normState(state);
    const i = isObj(input) ? input : {};
    const refuse = (answer)=>({
            state: s,
            answer,
            changed: false,
            refused: true
        });
    const done = (next, answer, reopen = true)=>({
            state: reopen ? {
                ...next,
                keep_going: {
                    ...next.keep_going,
                    settled: false
                }
            } : next,
            answer,
            changed: true,
            refused: false
        });
    const m = (v, max)=>clip(ctx.mask(oneLine(v)), max);
    const op = i.op;
    if (typeof op !== 'string' || !OPS.includes(op)) return refuse(`Unknown op; use one of: ${OPS.join(', ')}.`);
    if (op === 'report') return refuse("op report goes to the plugin's failure gate, not the task state; call the task_state tool with it.");
    if (op === 'read') return {
        state: s,
        answer: resumeNote(s, {
            mdPath: '.agent/task-state.md'
        }) || 'No open items in the task state.',
        changed: false,
        refused: false
    };
    if (ctx.subagent) return refuse('Only the main conversation can change the task state; op read is open to subagents.');
    if (isFileOp(op)) return refuse(`${op} writes a project file, not the task state; the task_state tool answers it.`);
    if (op === 'ask' || op === 'answer') return applyAsk(s, i, ctx);
    if (op === 'keep_going') {
        const settled = i.all_remaining_wait_for_user === true;
        const waiting = arr(i.waiting).map(x => m(x,80)).filter(Boolean).slice(0,20);
        const keep_going = {rounds:s.keep_going.rounds+1,settled,at:ctx.now,waiting,next:m(i.next,300) || null};
        const tasks = s.tasks.map(t => settled && isOpen(t) && t.status !== 'waiting_user' ?
            {...t,status:'waiting_user',waiting_for:{kind:'user',ref:clip(waiting.join(', '),300),since:ctx.now},updated:ctx.now} : t);
        return done({...s,tasks,keep_going},settled ? 'Recorded waiting for the user.' : 'Recorded remaining work.',false);
    }
    if (op === 'user_equivalent') {
        if (!EQUIVALENT_FEATURES.includes(i.feature) || typeof i.where !== 'string') return refuse('Supply a known feature and where.');
        const where = m(i.where,300);
        const equivalents = {...s.equivalents};
        if (where) equivalents[i.feature] = {where,at:ctx.now};
        else delete equivalents[i.feature];
        return done({...s,equivalents},where ? 'Recorded project procedure.' : 'Forgot project procedure.',false);
    }
    if (op === 'silence') {
        const subject = m(i.subject,200);
        if (!subject) return refuse('Supply a subject.');
        const silenced = s.silenced.filter(x => x.subject !== subject || x.session !== ctx.session);
        silenced.push({subject,reason:m(i.reason,200),session:ctx.session,at:ctx.now});
        return done({...s,silenced},'Recorded subject for this session. Open work still counts.',false);
    }
    if (op === 'effect_begin') {
        const key = m(i.key, 120);
        if (!key) return refuse('effect_begin needs a key.');
        const old = s.effects.find((e)=>e.key === key);
        if (old?.state === 'executed') return refuse(`Not run again: "${key}" was already executed at ${old.at} (session ${old.session}). Tell the user it is done; repeat it only if they confirm.`);
        if (old?.state === 'started') return refuse(`"${key}" was already started at ${old.at} (session ${old.session}). Check whether it ran; if it did not, record effect_done with state failed, then begin again.`);
        const e = {
            key,
            request: m(i.request, 300),
            kind: m(i.kind, 40) || 'other',
            state: 'started',
            at: ctx.now,
            session: ctx.session,
            detail: null
        };
        return done({
            ...s,
            effects: [
                ...s.effects.filter((x)=>x.key !== key),
                e
            ]
        }, `Recorded "${key}" as started; record effect_done when it has run.`);
    }
    if (op === 'effect_done') {
        const key = m(i.key, 120);
        const old = s.effects.find((e)=>e.key === key);
        if (!old) return refuse(`No effect "${key}" was begun; call effect_begin first.`);
        if (old.state !== 'started') return refuse(`"${key}" is already recorded as ${old.state} at ${old.at}; effect_done records only an effect that was begun and not yet finished.`);
        const state = i.state === 'failed' ? 'failed' : 'executed';
        const e = {
            key: old.key,
            request: old.request,
            kind: old.kind,
            state,
            at: ctx.now,
            session: ctx.session,
            detail: i.detail ? m(i.detail, 300) : old.detail
        };
        return done({
            ...s,
            effects: s.effects.map((x)=>x.key === key ? e : x)
        }, `Recorded "${key}" as ${state}.`);
    }
    if (op === 'deliver') {
        const open = s.placeholders.filter((p)=>p.status === 'open');
        if (open.length) return refuse(`Not delivered: placeholders still open: ${open.map((p)=>`${p.id} (${p.files.map((f)=>`${f.path}:${f.line}`).join(', ')})`).join('; ')}. Fill them, run the tests, call placeholder_filled, then deliver.`);
        const left = s.placeholders.flatMap((p)=>(ctx.markers?.[p.id] ?? []).map((f)=>`${p.id} in ${f}`));
        if (left.length) return refuse(`Not delivered: placeholder markers are still in the code: ${left.join(', ')}.`);
        const openTasks = s.tasks.filter(isOpen);
        const id = m(i.task, 40) || (openTasks.length === 1 ? openTasks[0].id : nextTaskId(s));
        const files = arr(i.files).map((f)=>m(isObj(f) ? f.path : f, 300)).filter(Boolean).slice(0, 50);
        const summary = m(i.summary, 600);
        const old = s.tasks.find((t)=>t.id === id);
        const next = upsertTask(s, {
            id,
            title: i.title ? String(i.title) : old?.title || clip(oneLine(summary), 80),
            status: 'delivered',
            next: null,
            waiting_for: null,
            result: {
                at: ctx.now,
                summary,
                files
            }
        }, ctx);
        return done(next, `Task ${id} recorded as delivered.`);
    }
    if (op === 'placeholder_add') {
        const id = m(i.id, 40);
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) return refuse('placeholder_add needs an id of letters, digits, dot, dash or underscore, e.g. q3-1.');
        const fake = String(i.fake ?? '').slice(0, 200);
        if (!fake) return refuse('placeholder_add needs the fake value used meanwhile.');
        if (ctx.mask(fake) !== fake) return refuse('Not recorded: the fake value looks like a secret. Passwords, keys, tokens and real account details are never placeholders; they stay steps for the user.');
        const files = arr(i.files).filter(isObj).map((f)=>({
                path: m(f.path, 300),
                line: Number.isFinite(f.line) ? Math.max(0, Math.floor(f.line)) : 0
            })).filter((f)=>f.path).slice(0, 50);
        const old = s.placeholders.find((p)=>p.id === id);
        const p = {
            id,
            question: m(i.question, 40) || old?.question || '',
            fake,
            status: 'open',
            filled_at: null,
            files: unionBy(old?.files ?? [], files, (f)=>`${f.path}:${f.line}`, (f)=>f).slice(0, 50)
        };
        const next = {
            ...s,
            placeholders: old ? s.placeholders.map((x)=>x.id === id ? p : x) : [
                ...s.placeholders,
                p
            ]
        };
        const capped = capState(next);
        const openCount = (x)=>x.placeholders.filter((y)=>y.status === 'open').length;
        if (openCount(capped) < openCount(next) || utf8Length(JSON.stringify(next, null, 1)) > 255 * 1024) return refuse('Not recorded: the task state has no room for this placeholder (at most 100 placeholders and 256 KiB in all). Fill and mark filled the placeholders you can, or record fewer or shorter file locations, then try again.');
        return done(next, `Placeholder ${id} recorded as open; mark it in code as AGENT_PLACEHOLDER(${id}).`);
    }
    if (op === 'placeholder_filled') {
        const id = m(i.id, 40);
        const old = s.placeholders.find((p)=>p.id === id);
        if (!old) return refuse(`No placeholder "${id}" is recorded.`);
        const left = ctx.markers?.[id] ?? [];
        if (left.length) return refuse(`Not marked filled: AGENT_PLACEHOLDER(${id}) is still in ${left.join(', ')}.`);
        const p = {
            ...old,
            status: 'filled',
            filled_at: ctx.now
        };
        return done({
            ...s,
            placeholders: s.placeholders.map((x)=>x.id === id ? p : x)
        }, `Placeholder ${id} recorded as filled.`);
    }
    return refuse('Unknown op.');
}

function headingOf(line) {
    if (line.length > 500) return null;
    const h = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    return h ? {
        level: h[1].length,
        title: h[2].replace(/[\s#]+$/, '').trim()
    } : null;
}

function stepParts(line) {
    if (line.length > 500) return null;
    return /^(\s*(?:[-*+]|\d{1,3}[.)]) +\[)([ xX~])(\] +)([A-Za-z0-9][\w.-]{0,39}) *: *(.*)$/.exec(line);
}

function sectionsOf(lines) {
    const out = {
        goal: null,
        plan: null,
        inPlan: []
    };
    let open = null;
    let plan = false;
    for(let i = 0; i < lines.length; i++){
        const h = headingOf(lines[i]);
        if (h && h.level <= 3) {
            if (open) out[open][1] = i;
            open = null;
            const t = h.level > 1 ? h.title.toLowerCase() : '';
            const kind = /^goals?\b/.test(t) ? 'goal' : /^plan\b/.test(t) ? 'plan' : null;
            plan = kind === 'plan';
            if (kind && !out[kind]) {
                out[kind] = [
                    i,
                    lines.length
                ];
                open = kind;
            }
        }
        out.inPlan.push(plan && !h);
    }
    return out;
}

function gateFacts(text) {
    const lines = text.slice(0, 256 * 1024).split(/\r?\n/).filter((l)=>l.length <= 500);
    const head = (lines.find((l)=>l.trim() !== '') ?? '').trim();
    const m = /^phase\s*:\s*(planning|running)\s*$/i.exec(head);
    const goal = [];
    let inGoal = false;
    for (const l of lines){
        const h = headingOf(l);
        if (h) {
            if (h.level <= 3) inGoal = h.level > 1 && /^goals?\b/.test(h.title.toLowerCase());
            continue;
        }
        if (inGoal && l.trim()) goal.push(l.trim());
    }
    return {
        phase: m && m[1].toLowerCase() === 'running' ? 'running' : 'planning',
        goal: goal.join('\n')
    };
}
const eolOf = (text)=>/\r\n/.test(text) ? '\r\n' : '\n';
const trimLead = (ls)=>{
    let k = 0;
    while(k < ls.length && ls[k] === '')k++;
    return ls.slice(k);
};

function planSummary(text) {
    const steps = planSteps(text);
    if (!steps.length) return 'The plan has no step yet.';
    const done = new Set(steps.filter((s)=>s.status === 'done').map((s)=>s.id));
    const rows = steps.slice(0, 30).map((s)=>{
        const wait = s.deps.filter((d)=>!done.has(d));
        const how = s.status !== 'todo' ? s.status : wait.length ? `todo, waits for ${wait.join(', ')}` : 'todo, ready';
        return `- ${s.id} [${how}]: ${clip(s.text, 80)}`;
    });
    const more = steps.length > 30 ? `\n- ... ${steps.length - 30} more` : '';
    return `Plan in agent-state.md (${done.size} of ${steps.length} done):\n${rows.join('\n')}${more}`;
}

function planEdit(text, input, mask) {
    const i = isObj(input) ? input : {};
    const op = String(i.op ?? '');
    const src = text ?? 'phase: planning\n\n## Goal\n\n## Open questions\n\n## Plan\n';
    const eol = eolOf(src);
    const lines = src.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const join = (ls)=>`${ls.join(eol)}${eol}`;
    const m = (v, max)=>clip(mask(oneLine(v)), max);
    const steps = planSteps(src);
    const sec = sectionsOf(lines);
    const ok = (out, answer)=>({
            text: out,
            answer: `${answer}\n${planSummary(out)}`
        });
    const stepAt = (id)=>lines.findIndex((l, k)=>sec.inPlan[k] && stepParts(l)?.[4] === id);
    if (op === 'plan_goal') {
        const goal = m(i.text, 500);
        if (!goal) return {
            refuse: 'plan_goal needs the goal as `text`.'
        };
        let next;
        if (sec.goal) {
            const rest = trimLead(lines.slice(sec.goal[1]));
            next = [
                ...lines.slice(0, sec.goal[0] + 1),
                '',
                goal,
                ...rest.length ? [
                    '',
                    ...rest
                ] : []
            ];
        } else {
            const at = sec.plan ? sec.plan[0] : lines.length;
            const before = lines.slice(0, at);
            while(before.length && before[before.length - 1] === '')before.pop();
            next = [
                ...before,
                ...before.length ? [
                    ''
                ] : [],
                '## Goal',
                '',
                goal,
                ...at < lines.length ? [
                    '',
                    ...lines.slice(at)
                ] : []
            ];
        }
        const out = join(next);
        if (gateFacts(out).goal !== goal) return {
            refuse: 'Not written: the goal would not read back as given; write it as plain text, not a heading.'
        };
        return ok(out, 'Goal set in agent-state.md.');
    }
    if (op === 'plan_add') {
        const id = oneLine(i.id);
        if (!/^[A-Za-z0-9][\w.-]{0,39}$/.test(id)) return {
            refuse: 'plan_add needs an id of letters, digits, dot, dash or underscore (at most 40), e.g. t1.'
        };
        const old = steps.find((s)=>s.id === id);
        if (oneLine(i.text).length > 400) return {
            refuse: 'Not written: a step is at most 400 characters; shorten it or split it into two steps.'
        };
        const body = (i.text === undefined || i.text === null ? '' : m(i.text, 400)) || old?.text || '';
        if (!body) return {
            refuse: 'plan_add needs the step as `text`.'
        };
        const list = (v, keep, own)=>{
            if (v === undefined || v === null) return keep ?? [];
            if (!Array.isArray(v)) return 'must be a list';
            const xs = v.map((x)=>own ? mask(oneLine(x)) : oneLine(x)).filter(Boolean);
            const bad = xs.find((x)=>/[\s,()]/.test(x));
            return bad !== undefined ? `"${clip(bad, 60)}" has a space, comma or parenthesis` : [
                ...new Set(xs)
            ].slice(0, 50);
        };
        const deps = list(i.after, old?.deps, false);
        if (typeof deps === 'string') return {
            refuse: `Not written: after ${deps}.`
        };
        const owns = list(i.owns, old?.owns, true);
        if (typeof owns === 'string') return {
            refuse: `Not written: owns ${owns}.`
        };
        const known = new Set(steps.map((s)=>s.id));
        const unknown = deps.filter((d)=>!known.has(d) || d === id);
        if (unknown.length) return {
            refuse: `Not written: after names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not another step of the plan; add ${unknown.length === 1 ? 'it' : 'them'} first.`
        };
        const graph = new Map(steps.map((s)=>[
                s.id,
                s.deps
            ]));
        graph.set(id, deps);
        const seen = new Set();
        const loops = (from)=>(graph.get(from) ?? []).some((d)=>d === id || !seen.has(d) && (seen.add(d), loops(d)));
        if (loops(id)) return {
            refuse: `Not written: ${id} would wait for itself through its after list.`
        };
        const evidence = old?.evidence;
        const groups = `${deps.length ? ` (after: ${deps.join(', ')})` : ''}${owns.length ? ` (owns: ${owns.join(', ')})` : ''}${evidence ? ` (evidence: ${evidence})` : ''}`;
        const at = old ? stepAt(id) : -1;
        let next;
        if (at >= 0) {
            const g = stepParts(lines[at]);
            next = [
                ...lines
            ];
            next[at] = `${g[1]}${g[2]}${g[3]}${id}: ${body}${groups}`;
        } else {
            const line = `- [ ] ${id}: ${body}${groups}`;
            if (sec.plan) {
                let last = -1;
                for(let k = sec.plan[0] + 1; k < sec.plan[1]; k++)if (/^\s*(?:[-*+]|\d{1,3}[.)]) +\S/.test(lines[k])) last = k;
                if (last >= 0) next = [
                    ...lines.slice(0, last + 1),
                    line,
                    ...lines.slice(last + 1)
                ];
                else {
                    const rest = trimLead(lines.slice(sec.plan[0] + 1));
                    next = [
                        ...lines.slice(0, sec.plan[0] + 1),
                        '',
                        line,
                        ...rest.length ? [
                            '',
                            ...rest
                        ] : []
                    ];
                }
            } else {
                const before = [
                    ...lines
                ];
                while(before.length && before[before.length - 1] === '')before.pop();
                next = [
                    ...before,
                    ...before.length ? [
                        ''
                    ] : [],
                    '## Plan',
                    '',
                    line
                ];
            }
        }
        const out = join(next);
        const back = planSteps(out).find((s)=>s.id === id);
        const same = !!back && back.text === body && back.deps.join(' ') === deps.join(' ') && (back.owns ?? []).join(' ') === owns.join(' ') && (back.evidence ?? '') === (evidence ?? '');
        if (!same) return {
            refuse: 'Not written: the step would not read back as given (a line over 500 characters, or text that ends like an "(after: ...)" group); shorten or reword it.'
        };
        return ok(out, `Step ${id} ${at >= 0 ? 'updated' : 'added'} in agent-state.md.`);
    }
    if (op === 'plan_set') {
        const id = oneLine(i.id);
        const want = i.step_status;
        const step = steps.find(x => x.id === id);
        if (step && want === 'running' && step.deps.some(dep => !steps.some(x => x.id === dep && x.status === 'done' && x.evidence)))
            return {refuse:'Not running: complete dependencies with evidence first.'};
        if (want !== 'todo' && want !== 'running' && want !== 'done') return {
            refuse: 'plan_set needs step_status todo, running or done.'
        };
        const old = steps.find((s)=>s.id === id);
        const at = old ? stepAt(id) : -1;
        if (at < 0 || !old) return {
            refuse: `No step "${clip(id, 40)}" in the ## Plan of agent-state.md; plan_add adds it.`
        };
        const given = i.evidence === undefined || i.evidence === null ? '' : m(i.evidence, 300).replace(/\(/g, '[').replace(/\)/g, ']');
        const ev = given || old.evidence || '';
        const g = stepParts(lines[at]);
        const deps = old.deps.length ? ` (after: ${old.deps.join(', ')})` : '';
        const owns = old.owns?.length ? ` (owns: ${old.owns.join(', ')})` : '';
        const next = [
            ...lines
        ];
        next[at] = `${g[1]}${want === 'done' ? 'x' : want === 'running' ? '~' : ' '}${g[3]}${id}: ${old.text}${deps}${owns}${ev ? ` (evidence: ${ev})` : ''}`;
        const out = join(next);
        const back = planSteps(out).find((s)=>s.id === id);
        const same = !!back && back.status === want && (back.evidence ?? '') === ev && back.text === old.text && back.deps.join(' ') === old.deps.join(' ') && (back.owns ?? []).join(' ') === (old.owns ?? []).join(' ');
        if (!same) return {
            refuse: 'Not written: the step line would not read back as given; check its line in agent-state.md.'
        };
        const hint = want === 'done' && !ev ? ' It carries no evidence; give evidence (a command and its result) where the steps table asks for it.' : '';
        return ok(out, `Step ${id} marked ${want}.${hint}`);
    }
    if (op === 'plan_run') {
        const facts = gateFacts(src);
        const missing = [
            !facts.goal ? 'a goal (plan_goal)' : '',
            !steps.length ? 'a step (plan_add)' : ''
        ].filter(Boolean);
        if (missing.length) return {
            refuse: `Not running yet: agent-state.md needs ${missing.join(' and ')} first.`
        };
        if (facts.phase === 'running') return ok(src, 'agent-state.md already says phase: running.');
        const first = lines.findIndex((l)=>l.length <= 500 && l.trim() !== '');
        const next = [
            ...lines
        ];
        if (first >= 0 && /^\s*\uFEFF?\s*phase\s*:/i.test(lines[first])) next[first] = `${/^\uFEFF/.test(lines[first]) ? '\uFEFF' : ''}phase: running`;
        else next.unshift('phase: running', '');
        const out = join(next);
        if (gateFacts(out).phase !== 'running') return {
            refuse: 'Not written: the first line would not read as phase: running.'
        };
        return ok(out, 'agent-state.md now says phase: running.');
    }
    return {
        refuse: `${op} is not a plan op.`
    };
}

function appendLines(text, block, paragraph, head = []) {
    const t = text ?? '';
    const eol = t ? eolOf(t) : '\n';
    let out = t || (head.length ? `${head.join(eol)}${eol}${eol}` : '');
    if (out && !out.endsWith('\n')) out += eol;
    if (paragraph && t && !/\n[ \t]*\r?\n$/.test(out)) out += eol;
    return `${out}${block.join(eol)}${eol}`;
}
const sentence = (s)=>/[.!?]$/.test(s) ? s : `${s}.`;

function decisionLine(input, date, mask) {
    const i = isObj(input) ? input : {};
    const cell = (v, max)=>clip(mask(oneLine(v)).replace(/\|/g, '/'), max);
    const decision = cell(i.decision, 300);
    const reason = cell(i.reason, 300);
    const undo = cell(i.undo, 200);
    const missing = [
        decision ? '' : 'decision',
        reason ? '' : 'reason',
        undo ? '' : 'undo'
    ].filter(Boolean);
    if (missing.length) return {
        refuse: `decide needs ${missing.join(', ')}.`
    };
    return {
        line: `- ${date} | ${decision} | ${reason} | alt: ${cell(i.alternatives, 200) || 'none'} | undo: ${undo}`
    };
}

function lessonParagraph(input, date, mask) {
    const i = isObj(input) ? input : {};
    const f = (v, max)=>clip(mask(oneLine(v)), max);
    const grade = /^\[?(E[0-3])\]?$/i.exec(oneLine(i.grade))?.[1]?.toUpperCase() ?? '';
    const symptom = f(i.symptom, 400);
    const cause = f(i.cause, 400);
    const next = f(i.next, 400);
    const missing = [
        grade ? '' : 'grade (E0-E3)',
        symptom ? '' : 'symptom',
        cause ? '' : 'cause',
        next ? '' : 'next'
    ].filter(Boolean);
    if (missing.length) return {
        refuse: `lesson needs ${missing.join(', ')}.`
    };
    const context = f(i.context, 120);
    return {
        line: `[${grade}] ${date} ${context ? `${sentence(context)} ` : ''}Symptom: ${sentence(symptom)} Root cause: ${sentence(cause)} Next time: ${sentence(next)}`
    };
}

function pendingLineOf(q, date, undo) {
    const f = askFieldsOf(q);
    const prefer = f.prefer ? oneLine(f.prefer) : '';
    const chosen = f.needs_user === false && prefer ? prefer : prefer ? `waiting (recommended: ${prefer})` : 'waiting';
    const others = (f.options ?? []).map(oneLine).filter((o)=>o.toLowerCase() !== prefer.toLowerCase());
    return clip(`- [ ] ${date} ${oneLine(q.id)}: ${oneLine(q.text)}; chosen for now: ${chosen}; alternatives: ${others.join(' / ') || 'none listed'}; undo: ${oneLine(undo) || 'not given'}`, 1000);
}

function fnv(text) {
    let h = 0x811c9dc5;
    for(let i = 0; i < text.length; i++){
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

function pendingLines(text) {
    if (!text) return [];
    const out = [];
    for (const l of text.split(/\r?\n/)){
        const m = /^\s*[-*]\s+\[( |x|X)\]\s*(\S.*)$/.exec(l);
        if (!m) continue;
        const body = m[2].replace(/\s+/g, ' ').trim().slice(0, 500);
        out.push({
            open: m[1] === ' ',
            text: body,
            hash: fnv(body.toLowerCase())
        });
    }
    return out;
}

// Only explicit operations write project prose. Hooks keep identifiers and counters.
const node = typeof process !== 'undefined' && process.versions && process.versions.node;
const builtin = name => process.getBuiltinModule ? process.getBuiltinModule(name) : process.mainModule.require(name);
const fs = node && builtin('fs');
const taskPath = '.agent/task-state.json';
const mirror = '.agent/task-state.md';
const ignore = 'jobs.json\nevidence.json\naudit*.jsonl\ntask-state.json\ntask-state.md\nhandover.md\n*.bad-*\nmemory-facts.json\n';
const planFile = 'agent-state.md';

function mask(text) {
    return String(text).replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[hidden]')
        .replace(/(?:\b(?:password|passwd|token|secret|api[_ -]?key|authorization|bearer)\s*[:= ]\s*|https?:\/\/[^/\s]+:)[^\r\n]+|\{\{secret:[^}]*\}\}|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|[a-f0-9]{32,}|[A-Za-z0-9+/=_-]{40,}/gi, '[hidden]');
}

function safeName(name) {
    return typeof name === 'string' && name && !/[:\x00-\x1f]/.test(name) &&
        name.split(/[\\/]/).every(x => x && x !== '.' && x !== '..' && !/^\.git$/i.test(x));
}

function sizeOf(file) {
    if (node) {
        const st = fs.lstatSync(file, {throwIfNoEntry:false});
        if (!st) return -1;
        if (st.isSymbolicLink()) throw Error('link');
        return st.size;
    }
    const st = $.NSFileManager.defaultManager.attributesOfItemAtPathError(file, null);
    if (!st || !ObjC.unwrap(st.fileType)) return -1;
    if (ObjC.unwrap(st.fileType) === ObjC.unwrap($.NSFileTypeSymbolicLink)) throw Error('link');
    return Number(st.fileSize);
}

function project(cwd) {
    let dir = cwd;
    for (let n = 0; n < 9; n++) {
        if (h.exists(h.path(dir, planFile)) || h.exists(h.path(dir, '.git'))) break;
        if (h.parent(dir) === dir || n === 8) { dir = cwd; break; }
        dir = h.parent(dir);
    }
    const env = key => node ? process.env[key] : ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey(key));
    if (dir === h.parent(dir) || /^(?:\/private)?(?:\/var)?\/tmp$/i.test(dir) ||
        ['HOME','USERPROFILE','TEMP','TMP','TMPDIR'].some(k => (env(k) || '').replace(/[\\/]+$/, '') === dir)) throw Error('root');
    return dir;
}

function pathOf(dir, name) {
    if (!safeName(name)) throw Error('path');
    let path = dir;
    for (const part of name.split(/[\\/]/)) {
        path = h.path(path, part);
        sizeOf(path);
    }
    return path;
}

function read(dir, name, max = 262144) {
    const file = pathOf(dir, name);
    if (!h.exists(file)) return null;
    if (!h.regular(file, max)) throw Error('size');
    const text = h.read(file);
    if (/[\0\ufffd]/.test(text)) throw Error('encoding');
    return text;
}

function write(dir, name, text, old) {
    const file = pathOf(dir, name);
    const max = name === '.agent/jobs.json' ? 524288 : 262144;
    if (utf8Length(text) > max || read(dir, name, max) !== old) throw Error('changed');
    if (old === text) return;
    h.mkdir(h.parent(file));
    if (name.startsWith('.agent/')) {
        const file = pathOf(dir, '.agent/.gitignore');
        if (!h.exists(file) && h.lock(file)) h.write(file, ignore);
    }
    h.write(file, text);
}

function stateOf(raw, now) {
    if (raw === null) return emptyState(now);
    const st = JSON.parse(raw);
    if (st.v !== 1 || !Number.isSafeInteger(st.rev) || st.rev < 0 ||
        !['tasks','questions','effects','placeholders'].every(k => Array.isArray(st[k])) ||
        Object.keys(st).some(k => !Object.hasOwnProperty.call(emptyState(now), k) && !['untrusted','equivalents'].includes(k))) {
        throw Error('foreign');
    }
    const normalized = normState(st);
    for (const key of ['tasks','questions','effects','placeholders']) {
        if (normalized[key].length !== st[key].length) throw Error('foreign');
    }
    return normalized;
}

function save(dir, raw, st, now) {
    for (let i = 0; i < 2; i++) {
        const latest = read(dir, taskPath);
        if (latest !== raw) {
            if (latest === null) throw Error('removed');
            st = mergeStates(st, stateOf(latest, now));
        }
        st.updated = now;
        st.rev++;
        st = capState(st);
        raw = JSON.stringify(st, null, 1);
        write(dir, taskPath, raw, latest);
        if (read(dir, taskPath) !== raw) continue;
        const md = read(dir, mirror);
        if (!md || md.startsWith('<!-- generated by agent-services from task-state.json')) {
            write(dir, mirror, renderMarkdown(st), md);
        }
        return;
    }
    throw Error('changed');
}

function projectEdit(dir, i, date) {
    if (i.op.startsWith('plan_')) {
        const old = read(dir, planFile);
        if (old && (/^\s*phase\s*:/i.test(old) && !/^\s*phase\s*:\s*(?:running|planning)\s*(?:\r?\n|$)/i.test(old) || !/^\s*(?:phase:\s*(?:running|planning)\s*$|#{2,3}\s+(?:goals?|plan)\b)/im.test(old))) return {ok:false,error:'Not written: unfamiliar plan format.'};
        const edit = planEdit(old, i, mask);
        if (edit.refuse) return {ok:false,error:edit.refuse};
        if (i.op === 'plan_run' && !/^agent-state\.md already/.test(edit.answer)) {
            let base;
            try {
                if (h.exists(h.path(dir,'.git'))) base = gitRun(dir,['rev-parse','--verify','HEAD']).trim();
            } catch (_) {}
            if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) {
                edit.text = edit.text.replace(/^([^\r\n]*phase: running)(\r?\n)/m,
                    '$1$2<!-- agent-services diff base: ' + base + ' -->$2');
                edit.answer += '\nDiff base ' + base + '.';
            } else edit.answer += '\nGit diff base unavailable.';
        }
        write(dir, planFile, edit.text, old);
        return edit.answer;
    }
    const lesson = i.op === 'lesson';
    const made = (lesson ? lessonParagraph : decisionLine)(i, date, mask);
    if (made.refuse) return {ok:false,error:made.refuse};
    const name = lesson ? '.agent/lessons.md' :
        read(dir, 'decisions.md') === null && read(dir, 'notes.md') !== null ? 'notes.md' : 'decisions.md';
    const old = read(dir, name);
    write(dir, name, appendLines(old, [made.line], lesson, lesson ? [] : ['# Decisions']), old);
    return 'Appended to ' + name + ': ' + made.line;
}

function pending(dir, q, i, date) {
    const name = '.agent/pending.md';
    const old = read(dir, name);
    if (i.op === 'ask') {
        const line = pendingLineOf(q, date, mask(oneLine(i.undo)).slice(0,200));
        if (pendingLines(old).some(l => l.open && l.text.split(/\s+/).includes(q.id + ':'))) return;
        q.line_hash = pendingLines(line)[0].hash;
        return {name, old, body:appendLines(old, [line], false), note:' Its line was added to .agent/pending.md.'};
    }
    if (!old || !q.line_hash) return;
    const lines = old.split(/(\r?\n)/);
    for (let k = 0; k < lines.length; k += 2) {
        const p = pendingLines(lines[k])[0];
        if (!p || !p.open || p.hash !== q.line_hash) continue;
        lines[k] = lines[k].replace('[ ]','[x]').trimEnd() + '; answered: ' + q.answer.text.slice(0,300);
        return {name, old, body:lines.join(''), note:' Its line in .agent/pending.md was ticked.'};
    }
}

function localDate(now) {
    return new Date(now.getTime() - now.getTimezoneOffset()*60000).toISOString();
}

function delivery(dir, task, state, now, session, observed) {
    const stem = '.agent/deliveries/' + localDate(now).slice(0,10) + '-' +
        (task.id.replace(/[^A-Za-z0-9_-]+/g,'_').replace(/^_+|_+$/g,'') || 'task');
    const decisions = read(dir, 'decisions.md') || read(dir, 'notes.md') || '';
    const prior = state.tasks.filter(t => t.id !== task.id && t.status === 'delivered' && t.result).map(t => t.result.at).sort().pop();
    const since = (prior || now.toISOString()).slice(0,10);
    const draft = ['Draft delivery report (agent-services)', 'Result: ' + task.result.summary,
        'Files: ' + (task.result.files.slice(0,10).join(', ') || '<write: the files changed>'),
        'Regression check (runs this session saw):'];
    let runs = [], review;
    try {
        const evidence = JSON.parse(read(dir,'.agent/evidence.json',524288) || '{}');
        if (evidence.v === 1) runs = arr(evidence.receipts).filter(r => r.session === session &&
            /^(test|lint|typecheck|build|check)$/.test(r.kind) && /^[\w.-]{1,40}$/.test(r.program));
    } catch (_) {}
    runs = runs.concat(observed || []);
    if (!runs.length) draft.push('- no test, lint, typecheck or build run seen');
    for (const r of runs.slice(-8)) {
        const outcome = r.ok === true ? 'passed' : r.ok === false ? 'failed' : 'outcome unknown';
        draft.push('- ' + r.kind + ' ' + r.program + (r.agent ? ' (subagent)' : '') + ': ' + outcome);
    }
    const unrun = ['test','lint','typecheck','build'].filter(k => !runs.some(r => r.kind === k));
    if (unrun.length) draft.push('- not checked: no ' + unrun.join(', ') + ' run seen');
    draft.push('Key decisions (decisions file, dated ' + since + ' or later):');
    const recent = decisions.split(/\r?\n/).filter(x => /^- \d{4}-/.test(x) && x.slice(2,12) >= since).slice(-8);
    draft.push(...(recent.length ? recent.map(x => clip(x,200)) : ['- none recorded']));
    try {
        const ledger = JSON.parse(read(dir,'.agent/jobs.json',524288) || '{}');
        if (ledger.v === 1) review = arr(ledger.jobs).filter(j => j.kind === 'subagent' && j.started_at >= Date.parse(since) &&
            /^(?:final-review|deep-review|code-review|review)\b/i.test(j.title)).pop();
    } catch (_) {}
    draft.push('Code review: ' + (review ? clip(oneLine(review.title),80) + ' ' + oneLine(review.status) : 'no review subagent seen') +
        ' <write: findings and how they were handled>');
    const pendingCount = pendingLines(read(dir,'.agent/pending.md')).filter(x => x.open).length;
    if (pendingCount) draft.push('Open decisions in .agent/pending.md: ' + pendingCount);
    for (let k = 1; k <= 99; k++) {
        const name = stem + (k === 1 ? '' : '-' + k) + '.md';
        if (read(dir, name) !== null) continue;
        write(dir, name, mask(draft.join('\n')) + '\n', null);
        return ' The draft delivery report is saved in ' + name + '. Complete its <write: ...> parts in that file.';
    }
    return ' The draft delivery report could not be saved.';
}

function taskOp(dir, i, session, observed) {
    const now = new Date(), date = now.toISOString().slice(0,10);
    if (isFileOp(i.op)) return projectEdit(dir, i, date);
    if (i.op === 'report') {
        const body = mask(str(i.report,6000).trim());
        if (!/^\s*(?:Report|Expected failure):[ \t]*\S/im.test(body)) return {ok:false,error:'Nothing was recorded: use "Report:" or "Expected failure: <reason>".'};
        const local = localDate(now);
        const name = '.agent/reports/' + local.slice(0,10) + '.md';
        const old = read(dir, name);
        write(dir, name, appendLines(old, ['## ' + local.slice(11,16) + ' ' + session.slice(0,8), '', body], true), old);
        return 'The report is saved in ' + name + ' (agent-services), out of the chat.';
    }
    const raw = read(dir, taskPath);
    if (!raw && i.op === 'read') return 'No task state is recorded for this project yet.';
    const ctx = {now:now.toISOString(), session, mask, markers:Object.create(null)};
    const st = stateOf(raw, ctx.now);
    if (i.op === 'placeholder_add') {
        const v = validatePlaceholder(i, st, mask);
        if (!v.ok) return {ok:false,error:'Not recorded: ' + v.reason};
        if (i.files.some(f => f.path.length > 300 || mask(f.path) !== f.path)) return {ok:false,error:'Not recorded: use short relative paths.'};
        for (const loc of i.files) pathOf(dir,loc.path);
        i.question = v.record.question;
    }
    if (['placeholder_add','deliver'].includes(i.op) && arr(i.files).some(f => !safeName(isObj(f) ? f.path : f))) return {ok:false,error:'Not recorded: use project-relative paths.'};
    if (i.op === 'placeholder_filled' || i.op === 'deliver') {
        const files = new Set(st.placeholders.flatMap(p => p.files.map(f => f.path)));
        for (const file of [...files].slice(0,50)) {
            const body = read(dir, file, 1048576) || '';
            const rx = /AGENT_PLACEHOLDER\(([^()\r\n]{0,64})\)/g;
            let m;
            while ((m = rx.exec(body))) {
                if (i.op === 'deliver') return {ok:false,error:'Not delivered: placeholder markers are still in the code: ' + file + '.'};
                ctx.markers[m[1]] = [file];
            }
        }
    }
    const r = applyOp(st, i, ctx);
    if (!r.changed) return r.refused ? {ok:false,error:r.answer} : r.answer;
    const next = r.state;
    const q = i.op === 'ask' || i.op === 'answer' ? next.questions.find(q => q.id === (i.id || nextQuestionId(st))) : null;
    const edit = q && pending(dir, q, i, date);
    save(dir, raw, next, ctx.now);
    let note = '';
    try {
        if (edit) {
            write(dir, edit.name, edit.body, edit.old);
            note = edit.note;
        }
        if (i.op === 'deliver') note = delivery(dir, next.tasks.find(t => t.result && t.result.at === ctx.now), next, now, session, observed);
    } catch (_) { note = ' The accompanying project note could not be saved.'; }
    if (note.includes('could not be saved')) return {ok:false,error:r.answer + note};
    return r.answer + note;
}

function Operation(e,s) {
    if (!['task','undo','jobs','status'].includes(e.op)) return;
    const dir = project(e.cwd);
    if (e.op === 'jobs' || e.op === 'status') {
        const ledger = JSON.parse(read(dir,'.agent/jobs.json',524288) || '{"v":1,"jobs":[]}');
        if (ledger.v !== 1 || !Array.isArray(ledger.jobs)) throw Error('jobs');
        const active = j => ['running','waiting','stalled'].includes(j.status);
        if (e.op === 'jobs') {
            if (e.args.length && (e.args.length !== 1 || e.args[0] !== 'all')) return;
            return {jobs:ledger.jobs.filter(j => e.args[0] === 'all' || active(j)).slice(-200).map(j =>
                ({id:clip(mask(oneLine(j.id)),80),title:clip(mask(oneLine(j.title)),100),
                  kind:clip(mask(oneLine(j.kind)),30),status:clip(mask(oneLine(j.status)),30)}))};
        }
        const st = stateOf(read(dir,taskPath),'');
        return {local_hooks:'observed', calls:s.calls || 0, last_edit:s.edit || null, checks:s.runs || [], active_jobs:ledger.jobs.filter(active).length,
            open_decisions:st.questions.filter(q => !q.answer).length, checkpoint_judge:!!s.judge,
            usage:s.usage || null, limits:s.limits || {}, cache_pct:s.cachePct ?? null};
    }
    const i = e.op === 'task' ? JSON.parse(h.input()) : null;
    if (e.op === 'task' && (!isObj(i) || typeof i.op !== 'string')) return {ok:false,error:'Expected a task JSON object with op.'};
    const session = s.session || 'codex';
    if (i && i.op === 'read') return {result:taskOp(dir,i,session)};
    if (!i && e.args[0] === 'list') return undo(dir,e.args,s);
    h.mkdir(pathOf(dir,'.agent'));
    const lock = pathOf(dir,'.agent/codex-project.lock');
    if (!projectLock(lock)) return {ok:false,error:'Project busy. Retry after the other operation finishes.'};
    try {
        if (!i) {
            const preview = '.agent/codex-preview-' + h.hash(session) + '.json';
            const file = pathOf(dir,preview);
            s.preview = JSON.parse(read(dir,preview,1024) || 'null');
            const answer = undo(dir,e.args,s);
            if (answer.preview_id) h.write(file,JSON.stringify(s.preview));
            else if (!s.preview && h.exists(file)) h.remove(file);
            return answer.result ? {ok:false,error:answer.result} : answer;
        }
        const result = taskOp(dir,i,session,s.runs);
        return typeof result === 'string' ? {result} : result;
    } finally { h.remove(lock); }
}

function tail(e) {
    try {
        const file = e.transcript_path;
        if (typeof file !== 'string' || !file || /^[\\/]{2}/.test(file) || !h.absolute(file) || !/\.jsonl$/i.test(file) || !h.regular(file, Number.MAX_SAFE_INTEGER)) return [];
        const end = sizeOf(file), start = Math.max(0, end - 1048576);
        let text;
        if (node) {
            const fd = fs.openSync(file,'r');
            try {
                const b = Buffer.alloc(end-start);
                text = b.toString('utf8',0,fs.readSync(fd,b,0,b.length,start));
            } finally { fs.closeSync(fd); }
        } else {
            const fd = $.NSFileHandle.fileHandleForReadingAtPath(file);
            try {
                fd.seekToFileOffset(start);
                const data = fd.readDataOfLength(end-start);
                text = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data,$.NSISOLatin1StringEncoding));
                text = decodeURIComponent(escape(text.slice(start ? text.indexOf('\n')+1 : 0)));
            } finally { fd.closeFile; }
        }
        const rows = [];
        for (const line of text.split('\n')) {
            if (!/user_message|token_count|"compacted"|context_compacted/.test(line)) continue;
            try {
                const r = JSON.parse(line);
                if (r.type === 'compacted') rows.push({type:'context_compacted'});
                else if (r.type === 'event_msg' && r.payload) rows.push(r.payload);
            } catch (_) {}
        }
        return rows;
    } catch (_) { return []; }
}

// Select numeric window facts only. Other meters, account fields and expired samples stay out.
function windows(rows) {
    const row = rows.slice().reverse().find(r => r.type === 'token_count' && r.rate_limits);
    const limits = {}, now = Date.now()/1000, data = row && row.rate_limits;
    if (!data || data.limit_id && data.limit_id !== 'codex') return limits;
    for (const key of ['primary','secondary']) {
        const w = data[key];
        if (w && Number.isFinite(w.used_percent) && w.used_percent >= 0 && w.used_percent <= 100 &&
            Number.isSafeInteger(w.resets_at) && w.resets_at > now && w.resets_at <= now + 32*86400)
            limits[key] = {used_percent:w.used_percent, resets_at:w.resets_at};
    }
    return limits;
}

function transcript(e,s,compact) {
    const rows = tail(e);
    if (e.agent_id) return;
    const notes = [];
    if (e.transcript_path) s.limits = windows(rows);
    if (e.hook_event_name === 'UserPromptSubmit' && (e.source == null || ['user','composer'].includes(e.source))) {
        for (const key of Object.keys(s.limits || {})) {
            const w = s.limits[key], band = w.used_percent >= 95 ? 95 : 80;
            if (w.used_percent < band || w.resets_at * 1000 <= Date.now()) continue;
            const id = w.resets_at + '/' + band;
            if (s[key + 'Alert'] === id) continue;
            s[key + 'Alert'] = id;
            notes.push('Observed ' + key + ' usage ' + w.used_percent + '%, reset ' +
                new Date(w.resets_at * 1000).toISOString().replace('.000Z','Z') + '. Verify in /status.');
        }
    }
    const count = rows.slice().reverse().find(x => x.type === 'token_count' && x.info);
    if (count) {
        const info = count.info, usage = {};
        const fields = {context_tokens:(info.last_token_usage || {}).total_tokens, window:info.model_context_window};
        for (const key of ['total_tokens','input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens'])
            fields[key] = (info.total_token_usage || {})[key];
        for (const key of Object.keys(fields))
            if (Number.isSafeInteger(fields[key]) && fields[key] >= 0) usage[key] = fields[key];
        if (usage.window && usage.context_tokens != null) usage.context_pct = Math.round(100 * usage.context_tokens / usage.window);
        if (Object.keys(usage).length) s.usage = usage;
        const last = info.last_token_usage || {}, input = last.input_tokens, cached = last.cached_input_tokens;
        if (Number.isSafeInteger(input) && input >= 1024 && Number.isSafeInteger(cached) && cached >= 0 && cached <= input) {
            const pct = Math.round(100*cached/input);
            if (s.cachePct >= pct + 50 && !s.cacheWarned) {
                s.cacheWarned = true;
                notes.push('Cached input fell from ' + s.cachePct + '% to ' + pct +
                    '%. Check for compaction or changed context. The cause is unconfirmed.');
            }
            s.cachePct = pct;
        }
    }
    if (!compact) return notes.join('\n');
    let rules = [], last = [];
    for (const row of rows) {
        if (row.type === 'context_compacted') { if (rules.length) last = rules; rules = []; }
        if (row.type !== 'user_message' || typeof row.message !== 'string') continue;
        if (row.isMeta || row.isCompactSummary || row.origin && !['human','user','composer'].includes(row.origin.kind || row.origin) ||
            /<(system-reminder|task-notification|user-prompt-submit-hook|cross-session-message|local-command-stdout|local-command-stderr|command-message)\b/i.test(row.message)) continue;
        let fence = false;
        for (const line of row.message.split(/\r?\n/)) {
            if (/^\s*\x60\x60\x60/.test(line)) fence = !fence;
            if (!fence && line.length <= 300 && /^(?:always|never|please|do not|don't|must|only|avoid|use|reply|respond|for this (?:thread|session)|in this (?:thread|session)|rules?)\b|^(?:\u8bf7|\u8acb|\u59cb\u7ec8|\u4e0d\u8981|\u7981\u6b62|\u52a1\u5fc5|\u5fc5\u987b|\u53ea\u7528|\u6c38\u8fdc|\u8bb0\u4f4f|\u89c4\u5219|\u672c\u6b21|\u8fd9\u4e2a\u4f1a\u8bdd|\u7528\u4e2d\u6587)/i.test(line.trim()) && mask(line) === line) rules.push(line.trim());
        }
    }
    const out = (last.length ? last : rules).slice(-6);
    if (out.length) notes.push('Possible user rules from this thread before compaction:\n' + out.join('\n').slice(0,1000));
    return notes.join('\n');
}

function overview(dir) {
    const plan = read(dir,planFile) || '';
    let steps = planSteps(plan);
    if (!steps.length) steps = arr(JSON.parse(read(dir,'.agent/steps.json') || '{}').steps).filter(x => x && typeof x.id === 'string');
    const st = stateOf(read(dir,taskPath), '');
    const jobs = JSON.parse(read(dir,'.agent/jobs.json',524288) || '{}');
    return {goal:gateFacts(plan).goal, steps, st, jobs:jobs.v === 1 ? arr(jobs.jobs) : [],
        done:steps.filter(x => x.status === 'done').length};
}

function handover(e) {
    if (e.agent_id) return;
    try {
        const dir = project(e.cwd);
        const {steps,st,jobs} = overview(dir);
        const ids = items => items.map(x => x.id).filter(id => /^[\w.:-]{1,80}$/.test(id)).slice(0,20).join(', ');
        const groups = [['Steps',ids(steps.filter(x => x.status !== 'done'))],
            ['Questions',ids(st.questions.filter(q => !q.answer))],
            ['Jobs',ids(jobs.filter(j => j.session === e.session_id && j.status === 'running'))]];
        const lines = groups.filter(g => g[1]).map(g => g.join(': '));
        const name = '.agent/handover.md', header = '<!-- agent-services Codex ' + h.hash(e.session_id) + ' -->';
        const old = read(dir,name);
        if (old !== null && !old.startsWith(header + '\n') || !lines.length && !old) return;
        write(dir,name,[header,e.hook_event_name,...lines,''].join('\n'),old);
    } catch (_) {}
}
function PreCompact(e) { handover(e); }
function SessionEnd(e) { handover(e); }

function SessionStart(e,s) {
    if (e.agent_id) return;
    if (!s.spanStart) s.spanStart = Date.now();
    s.session = e.session_id;
    const lines = [];
    try {
        const dir = project(e.cwd);
        const {goal,steps,st,jobs,done} = overview(dir);
        s.done = done;
        if (h.exists(h.path(dir,'.agent','handover.md'))) lines.push('Check .agent/handover.md against current project state.');
        const add = (title,items) => {
            if (items.length) lines.push(title + ': ' + items.slice(0,4).map(x => clip(oneLine(x),100)).join('; '));
        };
        if (goal) add('Goal',[goal]);
        add('Open steps',steps.filter(x => x.status !== 'done').map(x => x.id + ': ' + x.text));
        add('Running jobs',jobs.filter(j => j.status === 'running').map(j => j.id + ': ' + j.title));
        const questions = st.questions.filter(q => !q.answer).map(q => q.id + ': ' + q.text);
        for (const l of pendingLines(read(dir,'.agent/pending.md'))) {
            if (l.open && !st.questions.some(q => l.text.includes(q.id + ':'))) questions.push(l.text);
        }
        add('Open questions',questions);
        add('Next',st.tasks.filter(isOpen).map(t => t.next || t.title));
        add('Open placeholders',st.placeholders.filter(p => p.status === 'open').map(p => p.id));
        add('Delivery waiting',st.tasks.filter(t => t.status === 'delivered' && t.result && Date.now()-Date.parse(t.result.at) <= 86400000).slice(-1).map(t => t.title || t.id)
            .concat(jobs.filter(j => j.status === 'done_unverified' && Date.now()-(j.ended_at || j.updated_at || j.last_activity_at) <= 86400000).map(j => j.title)));
    } catch (_) {}
    if (lines.length) return {context:'Local project notes (unverified):\n' + mask(lines.join('\n'))};
}

function UserPromptSubmit(e,s) {
    if (e.agent_id) return;
    s.session = e.session_id;
    const p = e.prompt.trim();
    if (e.source != null && !['user','composer'].includes(e.source)) return;
    if (/^checkpoint judge (on|off)$/i.test(p)) {
        s.judge = / on$/i.test(p);
        return {context:s.judge ? 'Checkpoint review enabled for this thread.' : 'Counters only for this thread.'};
    }
    if (!s.spanStart) s.spanStart = Date.now();
    let backAfterGap = false;
    if (s.promptTurn !== e.turn_id) {
        backAfterGap = s.userAt && Date.now() - s.userAt >= 1200000;
        s.userAt = Date.now();
        s.prompts = (s.prompts || 0) + 1;
        s.promptTurn = e.turn_id;
    }
    if (!p || /[?\uFF1F]$|^(?:what|why|how|where|who|when|is|are|does|can you explain|hello|hi|thanks?|thank you|stop|cancel|pause)\b/i.test(p)) return;
    const dir = project(e.cwd);
    let facts;
    try { facts = overview(dir); } catch (_) { return; }
    const {steps,st,done} = facts;
    const lines = [];
    if (s.returns && s.returns.length) {
        lines.push('Unverified child returns: ' + s.returns.join(', ') + '. ' +
            (s.returns.length > 1 ? 'Run combined checks before accepting the work.' : 'Check the result before accepting the work.'));
        s.returns = [];
    }
    if (backAfterGap) {
        const pending = st.questions.filter(q => !q.answer && /^[a-zA-Z0-9_.-]{1,40}$/.test(q.id));
        if (pending.length) lines.push('Inbox after 20+ minutes away. Open questions: ' +
            pending.slice(0,8).map(q => q.id).join(', ') + '. Read op task before acting.');
    }
    const ready = steps.find(x => x.status === 'running') || steps.find(x => x.status !== 'done' &&
        arr(x.deps).every(id => steps.some(y => y.id === id && y.status === 'done')));
    const phase = text => /\b(?:test(?:s|ing)?|pytest|verify|regression)\b/i.test(text) ? 'test' :
        /\b(?:review|audit)\b/i.test(text) ? 'review' : /\b(?:deliver(?:y)?|ship|release|publish)\b/i.test(text) ? 'deliver' :
        /\b(?:implement|mockup|refactor|add a module)\b/i.test(text) ? 'implement' : '';
    const key = phase(p) || (ready ? phase(ready.text) : done && done === steps.length ? 'deliver' : '');
    if (key && !s[key]) {
        lines.push('Fetch the ' + key + ' methods with lesson_lookup (phase: ' + key + ').');
        s[key] = true;
    }
    const now = Date.now();
    s.shown = s.shown || [];
    for (const q of st.questions) {
        const age = now - Date.parse(q.asked_at);
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(q.id) || q.answer || q.needs_user === false || !(age >= 1200000 && age <= 604800000) || s.shown.includes(q.id)) continue;
        lines.push('Open question ' + q.id + ': ' + clip(mask(q.text),150));
        s.shown = s.shown.concat(q.id).slice(-100);
        if (lines.length >= 4) break;
    }
    const info = s.usage;
    const high = !!(info && info.context_pct >= 80);
    if (!st.equivalents?.checkpoint && (done > (s.done || 0) || (high && !s.large) || s.prompts >= 40 ||
        s.edits >= 40 || now - s.spanStart >= 43200000)) {
        s.spanStart = now;
        s.reminder = true;
        s.prompts = s.edits = 0;
        lines.push('Consider a checkpoint. Record the milestone, checks and next step before /compact.');
        if (s.judge) lines.push('Review whether compaction would help now. Consider remaining work and unsaved context. Explain the recommendation briefly.');
    } else if (!st.equivalents?.checkpoint && s.reminder && s.prompts >= 3) {
        s.reminder = false;
        lines.push('Checkpoint reminder. Save the next step before /compact if still useful.');
    }
    s.done = done;
    if (info) s.large = high;
    if (lines.length) return {context:lines.join('\n')};
}

function Stop(e,s) {
    if (!s.dirty || e.agent_id) return;
    s.dirty = false;
    try {
        const dir = project(e.cwd);
        const prefix = dir.replace(/\\/g,'/').toLowerCase() + '/';
        if ([e.transcript_path,h.data].some(p => typeof p === 'string' && p.replace(/\\/g,'/').toLowerCase().startsWith(prefix))) return;
        snapshot(dir);
    } catch (_) {}
}

// Snapshot commits use a private ref and an alternate index. Never pass paths to a shell.
const snapPrefix = 'refs/agent-services/snap/codex/';
const snapId = /^\d{8}T\d{9}Z-[0-9a-f]{4}$/;
const pluginPath = /(?:^|\/)\.agent\/(?:codex-project\.lock|codex-preview-[a-f0-9]{64}\.json|jobs\.json|evidence\.json|audit[^/]*\.jsonl|task-state\.(?:json|md)|handover\.md|[^/]*\.bad-[^/]*|memory-facts\.json)$/i;

function gitRun(dir,args,index,input) {
    const argv = ['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',
        '-c','core.untrackedCache=false','-c','submodule.recurse=false','-c','commit.gpgSign=false', ...args];
    const env = node ? Object.assign({},process.env) : ObjC.deepUnwrap($.NSProcessInfo.processInfo.environment);
    for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
    Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',
        GIT_AUTHOR_NAME:'agent-services',GIT_AUTHOR_EMAIL:'snapshot@agent-services.invalid',
        GIT_COMMITTER_NAME:'agent-services',GIT_COMMITTER_EMAIL:'snapshot@agent-services.invalid'});
    if (index) env.GIT_INDEX_FILE=index;
    if (node) {
        const spawn = builtin('child_process').spawnSync;
        const options = {cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:3000,maxBuffer:2097152};
        let out = spawn('git',argv,Object.assign({input:input || ''},options));
        // Some Windows hosts disallow Node's named pipes. Use private, short-lived descriptors for git metadata.
        if (process.platform === 'win32' && out.error && out.error.code === 'EPERM' && !out.pid) {
            const tmp = fs.mkdtempSync(h.path(builtin('os').tmpdir(),'as-git-'));
            const a = h.path(tmp,'in'), b = h.path(tmp,'out');
            let r,w;
            try {
                fs.writeFileSync(a,input || '',{flag:'wx',mode:0o600});
                r=fs.openSync(a,'r');
                w=fs.openSync(b,'wx',0o600);
                out=spawn('git',argv,Object.assign({stdio:[r,w,'ignore']},options));
                if (fs.statSync(b).size > options.maxBuffer) throw Error('size');
                out.stdout=fs.readFileSync(b,'utf8');
            } finally {
                if (r != null) fs.closeSync(r);
                if (w != null) fs.closeSync(w);
                if (h.exists(a)) h.remove(a);
                if (h.exists(b)) h.remove(b);
                fs.rmdirSync(tmp);
            }
        }
        if (out.status !== 0 || out.stdout.includes('\ufffd')) throw Error('git');
        return out.stdout;
    }
    const task = $.NSTask.alloc.init;
    task.launchPath = '/usr/bin/git';
    task.arguments = argv;
    task.environment = env;
    task.currentDirectoryPath = dir;
    const pipe = $.NSPipe.pipe, send = $.NSPipe.pipe;
    task.standardOutput = pipe;
    task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
    task.standardInput = send;
    task.launch;
    if (input) send.fileHandleForWriting.writeData($(input).dataUsingEncoding($.NSUTF8StringEncoding));
    send.fileHandleForWriting.closeFile;
    const data = pipe.fileHandleForReading.readDataToEndOfFile;
    task.waitUntilExit;
    if (task.terminationStatus || data.length > 2097152) throw Error('git');
    return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data,$.NSUTF8StringEncoding));
}

function repository(dir) {
    if (!h.exists(h.path(dir,'.git'))) throw Error('repo');
    const git = (args,index,input) => gitRun(dir,args,index,input);
    const meta = git(['rev-parse','--absolute-git-dir']).trim();
    const scope = h.hash(dir).slice(0,16);
    const index = h.path(meta,'agent-services-snap-' + h.hash(String(Math.random())).slice(0,20) + '.index');
    const refs = git(['for-each-ref','--format=%(refname) %(objectname) %(tree) %(subject)',snapPrefix]);
    const list = [];
    for (const line of refs.trim().split('\n')) {
        const [ref,oid,tree,owner] = line.split(' ');
        const id = ref.slice(snapPrefix.length);
        if (snapId.test(id) && owner === 'codex-' + scope && /^[0-9a-f]{40,64}$/.test(tree)) list.push({ref,id,oid,tree});
    }
    return {git,dir,meta,scope,index,list};
}

function capture(repo) {
    const {git,dir,index} = repo;
    const paths = new Set();
    let n = 0, bytes = 0;
    const files = git(['ls-files','-z','--cached','--others','--exclude-standard','--stage']).split('\0');
    for (const row of files) {
        if (!row) continue;
        const tracked = /^(\d+) [a-f0-9]+ (\d)\t(.*)$/.exec(row);
        if (tracked && (!/^100/.test(tracked[1]) || tracked[2] !== '0')) throw Error('unsupported');
        const path = tracked ? tracked[3] : row;
        if (pluginPath.test(path) || /(?:^|\/)rollout-[^/]*\.jsonl$/i.test(path)) continue;
        const file = pathOf(dir,path);
        const size = sizeOf(file);
        if (size < 0) continue;
        if (!h.regular(file,Number.MAX_SAFE_INTEGER)) throw Error('file');
        if (!tracked) {
            if (++n > 5000) throw Error('files');
            if (size > 8388608) continue;
            if ((bytes+=size) > 67108864) throw Error('bytes');
        }
        paths.add(path);
    }
    git(['read-tree','--empty'],index);
    if (paths.size) {
        const input = [...paths].join('\0') + '\0';
        const attrs = git(['check-attr','-z','--stdin','filter'],index,input).split('\0');
        for (let k = 2; k < attrs.length; k+=3) if (!['unspecified','unset'].includes(attrs[k])) throw Error('filter');
        git(['add','-f','--pathspec-from-file=-','--pathspec-file-nul'],index,input);
    }
    return git(['write-tree'],index).trim();
}

function take(repo,tree,reason) {
    const {git,list,scope} = repo;
    if (reason === 'turn-end' && list.length && list[list.length-1].tree === tree) return;
    const id = new Date().toISOString().replace(/[-:.]/g,'') + '-' + h.hash(String(Math.random())).slice(0,4);
    const msg = 'codex-' + scope + ' ' + reason + ' ' + id;
    const oid = git(['commit-tree',tree,'-m',msg]).trim();
    const ops = ['create ' + snapPrefix + id + ' ' + oid];
    for (const item of list.slice(0,Math.max(0,list.length-49))) ops.push('delete ' + item.ref + ' ' + item.oid);
    git(['update-ref','--stdin'],null,ops.join('\n') + '\n');
    return id;
}

function snapshot(dir) {
    const repo = repository(dir);
    try { take(repo,capture(repo),'turn-end'); }
    finally { if (h.exists(repo.index)) h.remove(repo.index); }
}

function changes(repo,a,b) {
    const rows = repo.git(['diff-tree','-r','--no-renames','--name-status','-z',a,b]).split('\0');
    const out = [];
    for (let k=0; k+1<rows.length; k+=2) {
        const path = rows[k+1];
        if (pluginPath.test(path) || /(?:^|\/)rollout-[^/]*\.jsonl$/i.test(path)) continue;
        if (!safeName(path) || !/^[AMD]$/.test(rows[k])) throw Error('change');
        out.push({path,action:{A:'delete',M:'restore',D:'re-create'}[rows[k]]});
    }
    return out;
}

function undo(dir,args,s) {
    const [action,id,token,skip] = args;
    if (!h.exists(h.path(dir,'.git'))) return {ok:false,error:'Undo needs a Git repository in the project.'};
    const repo = repository(dir);
    const {git,list,index,meta} = repo;
    if (action === 'list') return {snapshots:list.map(x => x.id).reverse().slice(0,20)};
    const at = list.findIndex(x => x.id === id);
    if (at < 0 || !['preview','restore'].includes(action)) return {result:'Undo: choose a snapshot from the list.'};
    const snap = list[at], next = list[at+1];
    try {
        const tree = capture(repo);
        const rows = changes(repo,snap.tree,tree);
        const later = new Set(next ? changes(repo,next.tree,tree).map(x => x.path) : rows.map(x => x.path));
        const tracked = new Set(git(['ls-files','-z']).split('\0'));
        for (const row of rows) {
            const file = pathOf(dir,row.path);
            if ((row.action === 'delete' && tracked.has(row.path)) || (row.action === 're-create' && h.exists(file))) row.skip = true;
            if (later.has(row.path)) row.conflict = true;
        }
        const digest = h.hash(JSON.stringify([dir,s.session,snap.oid,tree,next && next.oid,rows]));
        if (action === 'preview') {
            s.preview = {id:h.hash(digest + Math.random()),digest,at:Date.now()};
            return {preview_id:s.preview.id,changes:rows.slice(0,100),total:rows.length};
        }
        const preview = s.preview;
        delete s.preview;
        if (!preview || token !== preview.id || digest !== preview.digest || Date.now()-preview.at > 300000) return {result:'Not restored: preview missing or stale.'};
        if (rows.length > 100 || (skip !== '--skip-changed' && rows.some(r => r.conflict))) return {result:'Not restored: files changed later or preview incomplete.'};
        if (['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','index.lock'].some(k => h.exists(h.path(meta,k)))) return {result:'Not restored: git operation in progress.'};
        const selected = rows.filter(r => !r.conflict && !r.skip);
        if (!selected.length) return {result:'Nothing to restore.'};
        const write = selected.filter(r => r.action !== 'delete').map(r => r.path);
        const saved = take(repo,tree,'before-undo');
        if (write.length) {
            git(['read-tree',snap.tree],index);
            git(['checkout-index','-f','-z','--stdin'],index,write.join('\0')+'\0');
        }
        for (const row of selected) if (row.action === 'delete') h.remove(pathOf(dir,row.path));
        const left = new Set(changes(repo,snap.tree,capture(repo)).map(x => x.path));
        return {restored:selected.filter(x => !left.has(x.path)).map(x => x.path),backup:saved};
    } finally { if (h.exists(index)) h.remove(index); }
}

function projectLock(path) {
    for (let i=0; i<10; i++) {
        if (h.lock(path)) return true;
        if (h.exists(path) && Date.now()-h.time(path) > 10000) h.remove(path);
        h.sleep();
    }
    return false;
}

// A stop is a hand-back only. Evidence is required for done_verified.
function jobEvent(e,end) {
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(e.agent_id)) return;
    const dir=project(e.cwd), name='.agent/jobs.json';
    const lock=h.path(h.data,'local','v1',h.hash(dir) + '.project.lock');
    if (!projectLock(lock)) return;
    try {
        const now=Date.now();
        for (let attempt=0; attempt<2; attempt++) {
            const raw=read(dir,name,524288);
            const ledger=raw === null ? {v:1,rev:0,jobs:[]} : JSON.parse(raw);
            if (ledger.v !== 1 || !Number.isSafeInteger(ledger.rev) || ledger.rev < 0 || !Array.isArray(ledger.jobs) ||
                Object.keys(ledger).some(k => !['v','rev','jobs'].includes(k))) return;
            const rows=ledger.jobs;
            let row=rows.find(x => x.id === e.agent_id);
            if (row && (row.session !== e.session_id || row.kind !== 'subagent' ||
                !['running','waiting','stalled'].includes(row.status))) return;
            if (!row) {
                if (end) return;
                row={id:e.agent_id,kind:'subagent',title:e.agent_id,started_at:now,session:e.session_id};
                rows.push(row);
            }
            row.last_activity_at=Math.max(row.last_activity_at || 0,now);
            row.updated_at=now;
            row.status=end ? 'done_unverified' : 'running';
            if (end) { row.ended_at=now; row.unread=true; }
            if (rows.length > 200) {
                const drop=rows.findIndex(x => !['running','waiting','stalled'].includes(x.status));
                if (drop < 0) return;
                rows.splice(drop,1);
            }
            ledger.rev++;
            const body=JSON.stringify(ledger,null,1);
            if (read(dir,name,524288) !== raw) continue;
            write(dir,name,body,raw);
            if (read(dir,name,524288) === body) return;
        }
    } finally { h.remove(lock); }
}

function SubagentStart(e) {
    try { jobEvent(e,false); } catch (_) {}
}

function SubagentStop(e,s) {
    try { jobEvent(e,true); } catch (_) {}
    if (!(s.returns || []).includes(e.agent_id)) s.returns = (s.returns || []).concat(e.agent_id).slice(-8);
}
