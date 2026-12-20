'use strict';

// Let as.cmd retry with the original stdin on versions without recursive mkdir.
const [major, minor] = process.versions.node.split('.').map(Number);
if (process.platform === 'win32' && (major < 10 || (major === 10 && minor < 12))) process.exit(1);

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function read(file, limit) {
    const fd = typeof file === 'number' ? file : fs.openSync(file, 'r');
    const bytes = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    try {
        while (size <= limit) {
            const n = fs.readSync(fd, bytes, size, bytes.length - size, null);
            if (!n) return bytes.toString('utf8', 0, size);
            size += n;
        }
        throw Error('size');
    } finally {
        if (fd !== 0) fs.closeSync(fd);
    }
}

const host = {
    cwd: process.cwd(), data: process.env.PLUGIN_DATA,
    path: path.join, parent: path.dirname, absolute: path.isAbsolute,
    hash: s => crypto.createHash('sha256').update(s).digest('hex'),
    input: () => read(0, 1048576),
    read: f => read(f, 1048576),
    source: name => read(path.join(__dirname, name + '.js'), 262144),
    exists: fs.existsSync,
    files: fs.readdirSync,
    time: f => Math.floor(fs.lstatSync(f).mtimeMs),
    regular: (f, limit) => {
        const stat = fs.lstatSync(f);
        return stat.isFile() && stat.size <= limit;
    },
    mkdir: d => fs.mkdirSync(d, { recursive: true, mode: 0o700 }),
    remove: f => fs.unlinkSync(f),
    lock: f => {
        try {
            fs.writeFileSync(f, '', { flag: 'wx', mode: 0o600 });
            return true;
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            return false;
        }
    },
    sleep: () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15),
    write: (file, text) => {
        const temp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
        try {
            fs.renameSync(temp, file);
        } finally {
            if (fs.existsSync(temp)) fs.unlinkSync(temp);
        }
    },
    dir: __dirname
};

if (require.main !== module) {
    module.exports = host;
    return;
}

// The secret screen (envguard.cjs, generated from the Claude Code plugin's screen) for a Bash PreToolUse. It fails
// closed: an error while loading or running it is a refusal with this note.
const FAILED = 'agent-services note: the safety check could not process this command, so it was not run. Split it ' +
    'into shorter, simpler commands and run them one at a time; write long file contents with the file writing tool ' +
    'instead of a large heredoc. If the machine was busy, running the same command again may pass.';

function secretScreen(raw) {
    let e;
    try {
        e = JSON.parse(raw);
    } catch (_) {
        return null;
    }
    if (!e || e.hook_event_name !== 'PreToolUse' || e.tool_name !== 'Bash') return null;
    try {
        let command = e.tool_input && typeof e.tool_input === 'object' ? e.tool_input.command : undefined;
        if (Array.isArray(command)) command = command.join(' ');
        if (command !== undefined && command !== null && typeof command !== 'string') return FAILED;
        // Node before 18 cannot run the screen: the rules in guards.js alone check the call, as without Node.
        if (major < 18) return null;
        // Codex runs its shell tool in PowerShell on Windows and in a POSIX shell elsewhere.
        const deny = require('./envguard.cjs').screen(command || '', process.platform === 'win32' ? 'PowerShell' : 'Bash');
        return typeof deny === 'string' && deny ? deny : null;
    } catch (_) {
        return FAILED;
    }
}

function denied(answer) {
    return !!(answer && answer.hookSpecificOutput && answer.hookSpecificOutput.permissionDecision === 'deny');
}

let run, secret = null;
try {
    run = new Function('h', 'args', host.source('core') + '\nreturn main(h, args);');
    if (process.argv[2] === 'hook') {
        let raw = null;
        try {
            raw = host.input();
        } catch (_) {}
        host.input = () => {
            if (raw === null) throw Error('size');
            return raw;
        };
        secret = raw === null ? null : secretScreen(raw);
        host.secret = secret;
    }
    let answer = run(host, process.argv.slice(2));
    if (secret && !denied(answer)) {
        answer = {hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: secret}};
    }
    if (process.argv[2] === 'op' && answer.ok === false) process.exitCode = 1;
    console.log(JSON.stringify(answer));
} catch (_) {
    // Compilation failed before main could consume the event.
    if (secret) {
        console.log(JSON.stringify({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: secret}}));
    } else if (process.argv[2] === 'op') {
        console.log(JSON.stringify({ok:false,error:'Cannot read or update the project or session. Check JSON, file permissions and format.'}));
        process.exitCode = 1;
    } else if (!run && process.platform === 'win32') process.exitCode = 1;
    else console.log('{}');
}
