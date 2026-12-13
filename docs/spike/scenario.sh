#!/bin/bash
# usage: scen.sh <name> "<env for serve>" <pre-kill action: none|wait5|checkpoint>
cd "$(dirname "$0")"; . ./env.sh
./ctl.sh kill9; rm -rf /tmp/dl-spike/state/* /tmp/dl-spike/expire/* /tmp/dl-spike/acked.json; echo "== $1 ($2)"
./ctl.sh start $2
python3 memnet-spike.py load | tail -1
python3 memnet-spike.py write 5 | tail -1 | cut -c1-120
case "$3" in
 wait5) sleep 5;;
 checkpoint) memnet admin checkpoint --token "$MEMNET_ADMIN_TOKEN" --state-dir "$MEMNET_STATE_DIR" 2>&1 | tail -2; python3 memnet-spike.py write 3 | tail -1 | cut -c1-60;;
esac
./ctl.sh kill9
./ctl.sh start $2
sleep 2
python3 memnet-spike.py check
