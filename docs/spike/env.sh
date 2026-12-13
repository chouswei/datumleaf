# Throwaway spike environment. A private socket, state dir and random admin token; nothing shared, nothing deployed.
mkdir -p /tmp/dl-spike/state /tmp/dl-spike/expire
export PATH=/tmp/dl-spike/venv/bin:$PATH
export MEMNET_IPC_SOCKET=/tmp/dl-spike/memnet.sock
export MEMNET_STATE_DIR=/tmp/dl-spike/state
export MEMNET_EXPIRE_SNAPSHOT_DIR=/tmp/dl-spike/expire
export MEMNET_ADMIN_TOKEN=${MEMNET_ADMIN_TOKEN:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}
