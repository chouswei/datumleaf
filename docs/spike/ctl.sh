#!/bin/bash
# Start or kill ONLY the throwaway memnet serve this script started (pid file). Never pkill by name: the box is shared.
# usage: ctl.sh start [VAR=value ...] | kill9
. "$(dirname "$0")/env.sh"
PIDF=/tmp/dl-spike/serve.pid
case "$1" in
 start) shift; env "$@" nohup memnet serve --ipc >> /tmp/dl-spike/serve.log 2>&1 & echo $! > "$PIDF"; sleep 3;;
 kill9) [ -f "$PIDF" ] && kill -9 "$(cat "$PIDF")" 2>/dev/null; rm -f "$PIDF"; sleep 1;;
esac
