#!/bin/bash
label=hk.wands.bridge.codex.web
if launchctl list "$label" >/dev/null 2>&1; then launchctl remove "$label"; fi
