'use strict';

// The monitor issues idle receipts. The goal timer uses the loaded thread's MCP client.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {spawn, spawnSync} = require('child_process');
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

function queue(runCli, exe, thread, message) {
    return runCli(exe, ['queue','--thread',thread,'--resume','--message',message], 60000) !== undefined;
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
                queue(io.cli, exe, e.session_id, message);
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

// The local proxy carries WebSocket frames over its pipes. No listener or credential file is needed.
async function withAppServer(exe, threadId, timeout, use, launch = spawn) {
    const proc = launch(exe, ['app-server', 'proxy'], {windowsHide:true, stdio:['pipe','pipe','ignore']});
    try {
        const key = crypto.randomBytes(16).toString('base64');
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        const input = proc.stdout[Symbol.asyncIterator]();
        let buffer = Buffer.alloc(0), seq = 0;
        const read = async () => {
            const {done, value} = await input.next();
            if (done || buffer.length + value.length > limit) throw Error('app-server response');
            buffer = Buffer.concat([buffer, value]);
        };
        const send = (opcode, payload) => {
            const header = payload.length < 126 ? Buffer.from([0x80 | opcode, 0x80 | payload.length]) :
                Buffer.from([0x80 | opcode, 0xfe, payload.length >> 8, payload.length & 255]);
            if (payload.length > 65535) throw Error('app-server request size');
            const mask = crypto.randomBytes(4);
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            proc.stdin.write(Buffer.concat([header, mask, payload]));
        };
        const sendJson = obj => send(1, Buffer.from(JSON.stringify(obj)));
        const frame = async () => {
            while (buffer.length < 2) await read();
            const opcode = buffer[0] & 0x0f;
            if ((buffer[0] & 0xf0) !== 0x80 || buffer[1] & 0x80) throw Error('app-server frame');
            let size = buffer[1], offset = size === 127 ? 10 : size === 126 ? 4 : 2;
            while (buffer.length < offset) await read();
            if (size === 127) {
                if (buffer.readUInt32BE(2)) throw Error('app-server frame size');
                size = buffer.readUInt32BE(6);
            } else if (size === 126) size = buffer.readUInt16BE(2);
            if (offset + size > limit) throw Error('app-server frame size');
            while (buffer.length < offset + size) await read();
            const payload = buffer.subarray(offset, offset + size);
            buffer = buffer.subarray(offset + size);
            return {opcode, payload};
        };
        const rpc = async (method, params) => {
            const id = ++seq;
            sendJson({jsonrpc:'2.0', id, method, params});
            for (;;) {
                const {opcode, payload} = await frame();
                if (opcode === 9) { send(10, payload); continue; }
                if (opcode === 10) continue;
                if (opcode !== 1) throw Error('app-server disconnected');
                const msg = JSON.parse(payload.toString());
                if (msg.method || msg.id !== id) continue;
                if (msg.error) throw Error('app-server request failed');
                return msg.result;
            }
        };
        const started = async () => {
            proc.stdin.write('GET /rpc HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
                'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + key + '\r\n\r\n');
            let end;
            while ((end = buffer.indexOf('\r\n\r\n')) < 0) await read();
            const headers = buffer.subarray(0, end).toString().split('\r\n');
            if (!/^HTTP\/1\.[01] 101\b/.test(headers[0]) ||
                !headers.some(line => /^sec-websocket-accept:/i.test(line) && line.split(':')[1].trim() === accept)) {
                throw Error('app-server upgrade');
            }
            buffer = buffer.subarray(end + 4);
            await rpc('initialize', {clientInfo:{name:'agent-services-goal-push', version:'0.16.0'},
                capabilities:{experimentalApi:true}});
            sendJson({jsonrpc:'2.0', method:'initialized', params:{}});
            return use({
                thread: async () => (await rpc('thread/read', {threadId, includeTurns:false})).thread,
                tool: async (tool, args) => {
                    const result = await rpc('mcpServer/tool/call', {threadId, server:'agent-services', tool, arguments:args});
                    const block = result.content?.[0];
                    if (block?.type !== 'text' || typeof block.text !== 'string') throw Error('goal push response');
                    return result.isError ? {error:block.text} : JSON.parse(block.text);
                }
            });
        };
        proc.stdin.on('error', () => {});
        let timer;
        try {
            return await Promise.race([started(), new Promise((_, reject) => {
                timer = setTimeout(() => reject(Error('app-server timeout')), timeout);
                proc.once('error', reject);
            })]);
        } finally { clearTimeout(timer); }
    } finally { proc.kill(); }
}

function interactive(thread) {
    return thread?.ephemeral !== true && ['cli','vscode'].includes(thread?.source) &&
        ['idle','active'].includes(thread?.status?.type);
}

async function goalPush(e, io) {
    if (e.agent_id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e.session_id)) return {};
    if (e.hook_event_name === 'UserPromptSubmit') {
        if ((e.source != null && !['user','composer'].includes(e.source)) || typeof e.prompt !== 'string' ||
            !/^stop pushing[.!]?$/i.test(e.prompt.trim())) return {};
        let active = false;
        try {
            return await io.connect(async client => {
                if (!interactive(await client.thread())) return {};
                active = (await client.tool('push_status', {})).push?.active === true;
                if (!active) return {};
                const result = await client.tool('push_stop', {session:e.session_id, typed:true});
                if (typeof result.stopped !== 'boolean') throw Error('goal push stop');
                return {decision:'block', reason:result.stopped ? 'Goal push stopped.' : 'No active goal push to stop.'};
            });
        } catch (_) {
            return active ? {decision:'block', reason:'Could not confirm the stop. Type stop pushing again to retry.'} : {};
        }
    }
    if (e.hook_event_name !== 'SessionStart' || !['startup','resume'].includes(e.source)) return {};
    let checkedOwner = false, awaitingAck;
    while (io.alive()) {
        try {
            const keepPolling = await io.connect(async client => {
                const thread = await client.thread();
                if (!interactive(thread)) return false;
                if (awaitingAck) {
                    const result = await client.tool('push_ack', {session:e.session_id, claim_id:awaitingAck});
                    if (typeof result.acknowledged !== 'boolean') return result.error !== 'owner_only';
                    awaitingAck = undefined;
                    return true;
                }
                if (thread.status.type !== 'idle') return true;
                if (!checkedOwner) {
                    const status = await client.tool('push_status', {});
                    if (status.error) return status.error !== 'owner_only';
                    checkedOwner = true;
                }
                const claim = await client.tool('push_due', {session:e.session_id});
                if (claim.error === 'owner_only') return false;
                if (claim.due !== true || !/^wake_[0-9a-f]{16}$/.test(claim.claim_id) ||
                    typeof claim.prompt !== 'string' || claim.prompt.length > 18000 || claim.prompt.includes('\0')) return true;
                if ((await client.thread()).status?.type !== 'idle' || !io.alive()) return true;
                if (await io.queue(e.session_id, 'Automatic agent-services goal push wake-up.\n\n' + claim.prompt)) {
                    awaitingAck = claim.claim_id;
                    const result = await client.tool('push_ack', {session:e.session_id, claim_id:awaitingAck});
                    if (typeof result.acknowledged === 'boolean') awaitingAck = undefined;
                }
                return true;
            });
            if (keepPolling === false) break;
        } catch (_) {} // An unacknowledged claim remains due on the service.
        if (io.alive()) await io.sleep(10 * 60 * 1000);
    }
    return {};
}

module.exports = {run, alive, executable, goalPush, withAppServer};
if (require.main === module) {
    const pid = process.platform === 'win32' ? Number(process.argv[2]) : process.ppid;
    if (process.argv[3] === 'goal-push') {
        Promise.resolve().then(() => {
            const e = JSON.parse(h.input());
            const exe = executable();
            if (!exe || !alive(pid)) return {};
            return goalPush(e, {alive:() => alive(pid), sleep:ms => new Promise(resolve => setTimeout(resolve, ms)),
                connect:fn => withAppServer(exe, e.session_id, e.hook_event_name === 'UserPromptSubmit' ? 3500 : 80000, fn),
                queue:(thread, message) => queue(cli, exe, thread, message)});
        }).catch(() => ({})).then(result => console.log(JSON.stringify(result)));
    } else try {
        const cell = new Int32Array(new SharedArrayBuffer(4));
        run(JSON.parse(h.input()), pid, {now:Date.now, tick:() => process.uptime() * 1000,
            sleep:ms => Atomics.wait(cell, 0, 0, ms), alive, executable, cli});
        console.log('{}');
    } catch (_) { console.log('{}'); }
}
