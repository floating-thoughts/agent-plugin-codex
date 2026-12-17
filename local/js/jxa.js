ObjC.import('Foundation');

function run(argv) {
    try {
        const dir = argv.shift();
        const host = macHost(dir);
        const main = new Function('h', 'args', host.source('core') + '\nreturn main(h, args);');
        return JSON.stringify(main(host, argv));
    } catch (_) {
        return argv[0] === 'op' ? '{"ok":false,"error":"Cannot read or update project or session. Check JSON, permissions and format."}' : '{}';
    }
}

function macHost(dir) {
    const fm = $.NSFileManager.defaultManager;
    const env = $.NSProcessInfo.processInfo.environment;
    const path = (...parts) => parts.join('/').replace(/\/+/g, '/');
    const bytes = text => $(text).dataUsingEncoding($.NSUTF8StringEncoding);
    const attrs = f => fm.attributesOfItemAtPathError(f, null);
    function decode(data) {
        if (data.length > 1048576) throw Error('size');
        const text = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
        if (typeof text !== 'string') throw Error('read');
        return text;
    }
    function read(f) {
        if (attrs(f).fileSize > 1048576) throw Error('size');
        return decode($.NSData.dataWithContentsOfFile(f));
    }
    ObjC.bindFunction('CC_SHA256', ['void *', ['void *', 'unsigned int', 'void *']]);
    function hash(text) {
        const data = bytes(text);
        const out = $.NSMutableData.dataWithLength(32);
        $.CC_SHA256(data.bytes, data.length, out.mutableBytes);
        return hex(ObjC.unwrap(out.base64EncodedStringWithOptions(0)));
    }
    return {
        dir, path, hash, read,
        cwd: ObjC.unwrap(fm.currentDirectoryPath),
        data: ObjC.unwrap(env.objectForKey('PLUGIN_DATA')),
        absolute: f => f[0] === '/',
        parent: f => ObjC.unwrap($(f).stringByDeletingLastPathComponent),
        input: () => decode($.NSFileHandle.fileHandleWithStandardInput.readDataOfLength(1048577)),
        source: name => read(path(dir, name + '.js')),
        exists: f => fm.fileExistsAtPath(f),
        files: f => ObjC.deepUnwrap(fm.contentsOfDirectoryAtPathError(f, null)),
        time: f => Math.floor(attrs(f).fileModificationDate.timeIntervalSince1970 * 1000),
        regular: (f, limit) => ObjC.unwrap(attrs(f).fileType) === ObjC.unwrap($.NSFileTypeRegular) &&
            attrs(f).fileSize <= limit,
        mkdir: d => fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(d, true, null, null),
        remove: f => fm.removeItemAtPathError(f, null),
        lock: f => bytes('').writeToFileOptionsError(f, $.NSDataWritingWithoutOverwriting, Ref()),
        sleep: () => $.NSThread.sleepForTimeInterval(0.015),
        write: (f, text) => {
            if (!bytes(text).writeToFileAtomically(f, true)) throw Error('write');
        }
    };
}

function hex(base64) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let bits = 0, n = 0, result = '';
    for (const c of base64) {
        if (c === '=') break;
        bits = (bits << 6) | alphabet.indexOf(c);
        n += 6;
        while (n >= 8) {
            n -= 8;
            result += ('0' + ((bits >> n) & 255).toString(16)).slice(-2);
        }
    }
    return result;
}
