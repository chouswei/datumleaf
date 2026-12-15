#!/bin/bash
# Start or kill ONLY the throwaway memnet serve this script started (pid file). Never pkill by name: the box is shared.
# usage: ctl.sh start [VAR=value ...] | kill9
. "$(dirname "$0")/env.sh"
PIDF=$DL_SPIKE_DIR/serve.pid
case "$1" in
 start) shift
   if ss -ltn 2>/dev/null | grep -q ":$DL_SPIKE_PORT "; then echo "port $DL_SPIKE_PORT is busy; set DL_SPIKE_PORT" >&2; exit 1; fi
   env "$@" nohup memnet serve --host 127.0.0.1 --port "$DL_SPIKE_PORT" >> "$DL_SPIKE_DIR/serve.log" 2>&1 & echo $! > "$PIDF"; sleep 3;;
 kill9) [ -f "$PIDF" ] && kill -9 "$(cat "$PIDF")" 2>/dev/null; rm -f "$PIDF"; sleep 1;;
esac
