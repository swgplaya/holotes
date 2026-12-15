#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
set -eu

owner=${HOLOTES_E2E_BROWSER_OWNER:?missing Playwright runner PID}
case "$owner" in ''|*[!0-9]*) exit 125 ;; esac
# Playwright launches Chromium in its own session. Verify group ownership before
# signalling it, then guard that group even if a worker is killed abruptly.
stat="$(cat "/proc/$$/stat")"
IFS=' ' read -r state parent group rest <<EOF
${stat##*) }
EOF
[ "$group" = "$$" ] && [ "$owner" -gt 1 ] && [ "$parent" -gt 1 ] &&
    kill -0 "$owner" 2>/dev/null && kill -0 "$parent" 2>/dev/null || exit 125

browser=${HOLOTES_E2E_BROWSER_BINARY:?missing Chromium executable}
"$browser" "$@" <&0 &
browser_pid=$!
(
    while kill -0 "$owner" 2>/dev/null && kill -0 "$parent" 2>/dev/null; do
        sleep .2
    done
    kill -s KILL -- "-$$"
) &
watchdog=$!
status=0
wait "$browser_pid" || status=$?
kill "$watchdog" 2>/dev/null || :
wait "$watchdog" 2>/dev/null || :
exit "$status"
