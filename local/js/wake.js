'use strict';

// Standalone async Stop observer. Only the monitor can issue an idle receipt.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {spawnSync} = require('child_process');
const h = require('./node');
const limit = 1 << 20;
const windowMs = 7200000;
const backoff = [2000, 8000, 24000];
const token = () => crypto.randomBytes(12).toString('hex');

function executable() {
    const win = process.platform === 'win32';
    const cwd = fs.realpathSync(h.cwd);
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (!path.isAbsolute(dir) || (win && !/^[a-z]:[\\/]/i.test(dir))) continue;
        try {
            if (!path.relative(cwd, fs.realpathSync(dir))) continue;
            const file = fs.realpathSync(path.join(dir, win ? 'codex.exe' : 'codex'));
            if (!path.relative(cwd, path.dirname(file)) || !fs.statSync(file).isFile()) continue;
            fs.accessSync(file, fs.constants.X_OK);
            return file;
        } catch (_) {}
    }
}

function cli(file, args, timeout) {
    const p = spawnSync(file, args, {timeout, killSignal:'SIGKILL', windowsHide:true,
        stdio:['ignore', 'pipe', 'ignore'], maxBuffer:limit, encoding:'utf8'});
    if (p.status === 0) return p.stdout;
}

function alive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
        process.kill(pid, 0);
        return process.platform === 'win32' || process.ppid === pid;
    } catch (_) { return false; }
}

function completed(e, w, cache) {
    const file = e.transcript_path;
    if (!file || !w.shells.length || !path.isAbsolute(file) || !file.endsWith('.jsonl') || /^[\\/]{2}/.test(file)) return;
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) return;
        const stamp = stat.size + ':' + stat.mtimeMs;
        if (cache.stamp === stamp) return;
        const buf = Buffer.alloc(Math.min(limit, stat.size));
        const fd = fs.openSync(file, 'r');
        let n;
        try { n = fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length); }
        finally { fs.closeSync(fd); }
        for (const line of buf.toString('utf8', 0, n).split('\n')) {
            if (!line.includes('item_completed')) continue;
            try {
                const row = JSON.parse(line), p = row.payload, item = p.item;
                if (row.type !== 'event_msg' || p.type !== 'item_completed' || p.thread_id !== e.session_id ||
                    !Number.isSafeInteger(p.completed_at_ms) || p.completed_at_ms < w.at ||
                    item.type !== 'CommandExecution' || !w.shells.includes(item.id)) continue;
                if (/^(declined|interrupted|cancelled|canceled|aborted|rejected)$/i.test(item.status)) cache.skip.add(item.id);
                else if (/^(completed|failed)$/i.test(item.status) && Number.isInteger(item.exit_code))
                    cache.done.set(item.id, item.exit_code !== 0 || /^failed$/i.test(item.status));
            } catch (_) {}
        }
        if (n === buf.length) cache.stamp = stamp;
    } catch (_) {} // History is optional and may still be flushing.
}

function ready(m, e, age, cache) {
    if (age < backoff[m.wakes]) return;
    const w = m.wait;
    completed(e, w, cache);
    const parent = m.actors.find(a => !a.id);
    const calls = w.shells.filter(id => !cache.skip.has(id) && !w.skipped.includes(id) &&
        (cache.done.has(id) || !parent.shells.includes(id)));
    if (calls.length) {
        const failed = calls.some(id => cache.done.get(id) || w.failed.includes(id));
        return [failed ? 'A background command ended with an error' : 'A background command finished', calls];
    }
    if (w.children.some(id => !m.children.some(c => c.id === id) && (m.closed || []).some(c => c.id === id)))
        return ['A subagent returned', []];
    if (w.delay && age >= w.delay * 1000) return ['The requested check timer elapsed', []];
}

function run(e, pid, io) {
    if (e.hook_event_name !== 'Stop' || e.agent_id || !e.last_assistant_message || !h.data || !path.isAbsolute(h.data) ||
        typeof e.turn_id !== 'string' || typeof e.session_id !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e.session_id) ||
        !/^[\w.:-]{1,200}$/.test(e.turn_id) || typeof e.stop_hook_active !== 'boolean') return;
    const file = path.join(h.data, 'local', 'v1', h.hash(e.session_id) + '.json');
    const folder = h.hash(e.cwd), owner = token(), start = io.tick();
    const cache = {done:new Map(), skip:new Set()};
    function read() {
        if (!h.regular(file, limit)) throw Error('unsafe state');
        const s = JSON.parse(h.read(file)), m = s.monitor, w = m.wait;
        if (s.v !== 1 || s.folder !== folder || m.turn !== e.turn_id || m.enabled !== true || m.paused !== false ||
            ![undefined, true].includes(m.wakeEnabled) || m.wakePending ||
            !Number.isInteger(m.wakes) || !backoff[m.wakes]) throw Error('inactive');
        if (m.idleTurn !== e.turn_id || !w || w.active !== e.stop_hook_active) return;
        const age = io.now() - w.at;
        if (!Number.isSafeInteger(w.at) || age < 0 || age > windowMs + 10000) throw Error('expired');
        return s;
    }
    function update(change) {
        for (let tries = 1; !h.lock(file + '.lock'); tries++) {
            if (tries === 10) return false;
            h.sleep();
        }
        try {
            const state = read();
            if (!state || !io.alive(pid) || !change(state.monitor)) return false;
            const text = JSON.stringify(state);
            if (Buffer.byteLength(text) > limit) return false;
            h.write(file, text);
            return true;
        } finally { h.remove(file + '.lock'); }
    }
    // A second Stop can replace the receipt. Only one observer owns each receipt.
    for (;;) {
        if (!io.alive(pid) || io.tick() - start >= 6000) return;
        if (h.exists(file) && read()) {
            if (update(m => {
                if (m.wait.owner) return false;
                m.wait.owner = owner;
                return true;
            })) break;
            if (read()?.monitor.wait.owner) return;
        }
        io.sleep(250);
    }
    while (io.alive(pid) && io.tick() - start <= windowMs + 10000) {
        const m = read()?.monitor;
        if (!m || m.wait.owner !== owner) return;
        const age = io.now() - m.wait.at;
        const result = ready(m, e, age, cache);
        if (result) {
            const exe = io.executable();
            let online = false;
            try {
                const status = exe && JSON.parse(io.cli(exe, ['app-server','daemon','version'], 20000));
                online = status && status.status === 'running' && status.appServerVersion;
            } catch (_) {}
            const [reason, calls] = result;
            const id = token(), at = io.now();
            // No process waits under the lock. An ambiguous queue outcome is never retried.
            if (update(current => {
                if (current.wait.owner !== owner || current.wait.skipped.some(call => calls.includes(call))) return false;
                if (online) {
                    current.wakePending = {id, at, turn:e.turn_id};
                    current.wakes++;
                    current.woken.push(...calls);
                } else {
                    current.wakeNote = true;
                    delete current.idleTurn;
                }
                return true;
            }) && online && io.alive(pid)) {
                const message = 'Automatic agent-services follow-up [' + id + ' at ' + at + '] (Unix ms). ' + reason +
                    '. No user request or permission is implied. Ignore if already handled, stopped, monitoring is off or the user has written since. Otherwise verify and continue the open plan or report the result.';
                io.cli(exe, ['queue','--thread',e.session_id,'--resume','--message',message], 60000);
            }
            return;
        }
        if (age >= windowMs || (!m.wait.delay && !m.wait.children.length &&
            m.wait.shells.every(id => cache.skip.has(id) || m.wait.skipped.includes(id)))) return;
        const interval = age < 60000 ? 1000 : age < 300000 ? 5000 : 15000;
        const due = m.wait.delay * 1000;
        io.sleep(Math.min(interval, (due > age ? due : windowMs) - age));
    }
}

module.exports = {run, alive, executable};
if (require.main === module) {
    try {
        const pid = process.platform === 'win32' ? Number(process.argv[2]) : process.ppid;
        const cell = new Int32Array(new SharedArrayBuffer(4));
        run(JSON.parse(h.input()), pid, {now:Date.now, tick:() => process.uptime() * 1000,
            sleep:ms => Atomics.wait(cell, 0, 0, ms), alive, executable, cli});
    } catch (_) {}
    console.log('{}');
}
