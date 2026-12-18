#!/bin/bash
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
url=http://127.0.0.1:17326/
label=hk.wands.bridge.codex.web
check() { curl -fsS --max-time 2 --noproxy '*' "$url" 2>/dev/null | grep -q 'WANDS Bridge'; }
if ! check; then
    if ! command -v node >/dev/null; then echo '请先安装 Node.js 22.14 或更高版本';exit 1;fi
    if ! launchctl list "$label" >/dev/null 2>&1; then
        launchctl submit -l "$label" -- "$(command -v node)" "$PWD/server.mjs"
    fi
    for i in {1..30}; do if check; then break; fi;sleep 0.2; done
fi
if ! check;then echo '未能打开收件箱，请检查端口 17326。';exit 1;fi
if [[ "${1:-}" != "--no-open" ]]; then open "$url"; fi
