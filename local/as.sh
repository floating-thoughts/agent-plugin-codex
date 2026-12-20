#!/bin/sh
umask 077
if [ "$1" = wake ] || [ "$1" = goal-push ]; then
    # Replace both shells so Node can track the original host directly.
    here=$(pwd -P)
    IFS=:
    set -f
    for d in $PATH; do
        case "$d" in
            /*) [ -x "$d/node" ] && [ -f "$d/node" ] && [ "$(cd -P "$d" && pwd)" != "$here" ] || continue
                exec "$d/node" "$PLUGIN_ROOT/local/js/wake.js" 0 "$1" 2>/dev/null ;;
        esac
    done
    printf '%s\n' '{}'
    exit 0
fi
dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)/js
answer=
# Node first: only the Node entry runs the secret screen (envguard.cjs); JXA (macOS without Node) runs the rules alone.
if command -v node >/dev/null 2>&1; then
    answer=$(node "$dir/node.js" "$@" 2>/dev/null)
elif [ -x /usr/bin/osascript ]; then
    answer=$(/usr/bin/osascript -l JavaScript "$dir/jxa.js" "$dir" "$@" 2>/dev/null)
fi
if [ "$1" = op ]; then
    case "$answer" in
        ''|'{}') printf '%s\n' '{"ok":false,"error":"Missing or failed local runtime."}'; exit 1 ;;
        '{"ok":false,'*) printf '%s\n' "$answer"; exit 1 ;;
    esac
fi
[ -n "$answer" ] || answer='{}'
printf '%s\n' "$answer"
