#!/bin/bash
# usage: scenario.sh <name> "<env for serve>" <pre-kill action: none|wait5|checkpoint> [durable: 0|1]
cd "$(dirname "$0")"; . ./env.sh
S=$DL_SPIKE_DIR
./ctl.sh kill9; rm -rf $S/state/* $S/expire/* $S/acked.json $S/registry.json; echo "== $1 ($2) durable=${4:-0}"
./ctl.sh start $2
export SPIKE_DURABLE=${4:-0}
python3 memnet-spike.py load | grep "^TOTAL"
python3 memnet-spike.py write 5 >/dev/null
case "$3" in
 wait5) sleep 5;;
 checkpoint) memnet admin checkpoint --token "$MEMNET_ADMIN_TOKEN" --state-dir "$MEMNET_STATE_DIR" 2>&1 | tail -1; python3 memnet-spike.py write 3 >/dev/null;;
esac
./ctl.sh kill9
./ctl.sh start $2
sleep 2
python3 memnet-spike.py check | sed 's/mn_[0-9a-f]* //'
