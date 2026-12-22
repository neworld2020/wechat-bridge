#!/bin/bash
label=hk.yunguo.web
# Unload for this login session. Sending SIGTERM alone would trigger KeepAlive.
if launchctl list "$label" >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/$label"
fi
