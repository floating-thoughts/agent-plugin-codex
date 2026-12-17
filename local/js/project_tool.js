// events PostToolUse
function PostToolUse(e,s) {
    s.session = e.session_id;
    s.calls = (s.calls || 0) + 1;
    const result = e.tool_response || {};
    if (e.tool_name === 'Bash' && typeof e.tool_input.command === 'string') {
        const m = /^(?:python(?:3)?\s+-m\s+)?(pytest|unittest|ruff|eslint|mypy|tsc|cargo test|go test|npm test|npm run (?:test|lint|build|typecheck)|cargo build|dotnet test|dotnet build)(?:\s|$)/i.exec(e.tool_input.command.trim());
        const exit = typeof result === 'string' && /^(?:Chunk ID: [\w.-]+\r?\n)?(?:Wall time: [\d.]+ seconds?\r?\n)?(?:exit code:?|process exited with code)\s*(-?\d+)\s*(?:\r?\n|$)/i.exec(result);
        const code = exit ? Number(exit[1]) : result.exit_code ?? result.exitCode;
        if (m && Number.isInteger(code) && !/[;&|\r\n]/.test(e.tool_input.command.trim())) {
            const key = m[1].toLowerCase();
            const kind = /build/.test(key) ? 'build' : /lint|ruff/.test(key) ? 'lint' : /typecheck|mypy|tsc/.test(key) ? 'typecheck' : 'test';
            s.runs = (s.runs || []).concat({program:key.split(' ')[0],kind,ok:code===0,agent:e.agent_id || '',end:Date.now()}).slice(-20);
        }
    }
    if (e.tool_response && (e.tool_response.isError || e.tool_response.is_error)) return;
    if (e.tool_name === 'apply_patch') {
        s.dirty = true;
        s.edit = Date.now();
        s.edits = (s.edits || 0) + 1;
    }
    if (e.tool_name !== 'Bash' || typeof e.tool_input.command !== 'string') return;
    const readOnly = /^(?:basename|cat|cd|cmp|date|diff|dir|dirname|du|df|echo|false|file|find|findstr|format-list|format-table|get-childitem|get-content|get-date|get-filehash|get-item|get-location|get-process|grep|head|hostname|jq|less|ls|md5sum|measure-object|more|out-string|printenv|pwd|readlink|realpath|resolve-path|rg|select-object|select-string|sha256sum|sleep|sort|sort-object|stat|tail|test|test-path|tree|true|type|uniq|wc|where|where-object|which|whoami|write-host|write-output|git\s+(?:blame|cat-file|check-attr|check-ignore|count-objects|describe|diff|for-each-ref|grep|help|log|ls-files|ls-tree|merge-base|name-rev|rev-list|rev-parse|shortlog|show|show-ref|status|var|version))(?:\s|$)/i;
    const stages = e.tool_input.command.replace(/"[^"]*"|'[^']*'/g,'Q').split(/[;&|\n]/);
    if (stages.some(x => x.trim() && (!readOnly.test(x.trim()) || />|^\s*find\s.*-(?:delete|exec|ok|fprint)/i.test(x)))) {
        s.dirty = true;
        s.edits = (s.edits || 0) + 1;
    }
}
