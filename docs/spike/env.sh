# Throwaway spike environment. TCP on 127.0.0.1 (serve --ipc was removed in MemNet 0.22.0), a private state dir and a random admin token; nothing shared, nothing deployed.
# Override the work dir with DL_SPIKE_DIR and the port with DL_SPIKE_PORT.
export DL_SPIKE_DIR=${DL_SPIKE_DIR:-/tmp/dl-spike}
export DL_SPIKE_PORT=${DL_SPIKE_PORT:-18793}
mkdir -p "$DL_SPIKE_DIR/state" "$DL_SPIKE_DIR/expire"
export PATH=$DL_SPIKE_DIR/venv/bin:$PATH
export MEMNET_SERVE_HOST=127.0.0.1
export MEMNET_SERVE_PORT=$DL_SPIKE_PORT
export MEMNET_STATE_DIR=$DL_SPIKE_DIR/state
export MEMNET_EXPIRE_SNAPSHOT_DIR=$DL_SPIKE_DIR/expire
export MEMNET_ADMIN_TOKEN=${MEMNET_ADMIN_TOKEN:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}
