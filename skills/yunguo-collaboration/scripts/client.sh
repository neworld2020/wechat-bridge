#!/bin/bash
# Use the same Node runtime as the Mac login item, even without npm on the agent's PATH.
set -eu
cd "$(dirname "$0")"
item="$HOME/Library/LaunchAgents/hk.yunguo.web.plist"
if [[ -f "$item" ]]; then
  node_bin=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$item")
  exec "$node_bin" ./client.mjs "$@"
fi
exec node ./client.mjs "$@"
