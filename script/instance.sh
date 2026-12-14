#!/bin/sh
# Runs another local Amana instance beside the development stack (docker-compose.instance.yml):
#
#   script/instance.sh <n> <docker compose arguments>
#
# n from 2 to 9 names it and sets its ports: 2 is http://deux.localhost:5327 with its identity
# provider on 8602, 3 is http://trois.localhost:5337 on 8612, and so on by tens. For example:
#
#   script/instance.sh 2 up -d                          # start it, on the stack's images
#   python3 script/seed-timu.py                         # with the variables printed by `env`
#   script/instance.sh 2 down                           # stop it, its data kept (-v forgets them)
#   script/instance.sh 2 env                            # its address and what seed-timu.py needs
set -eu

usage() {
    echo "usage: script/instance.sh <2-9> <docker compose arguments> | <2-9> env" >&2
    exit 2
}

[ $# -ge 2 ] || usage
n=$1
shift
case $n in
    [2-9]) ;;
    *) usage ;;
esac

root=$(cd "$(dirname "$0")/.." && pwd)
names="deux trois quatre cinq six sept huit neuf"
host=$(echo "$names" | cut -d' ' -f$((n - 1))).localhost
offset=$(((n - 1) * 10))
port=$((5317 + offset))
issuerd_port=$((8592 + offset))
dir=$root/.instances/$n

if [ "$1" = env ]; then
    echo "address: http://$host:$port"
    echo "export COMPOSE_PROJECT_NAME=amana-$n COMPOSE_FILE=compose.yaml:docker-compose.instance.yml" \
        "INSTANCE_DIR=$dir INSTANCE_HOST=$host INSTANCE_PORT=$port ISSUERD_PORT=$issuerd_port" \
        "TIMU_URL=http://127.0.0.1:$port"
    exit 0
fi

# The stack's provisioning, its web addresses this instance's.
mkdir -p "$dir"
sed "s#http://127.0.0.1:5317#http://$host:$port#g" "$root/config/issuerd/provision.yaml" > "$dir/provision.yaml"

cd "$root"
INSTANCE_DIR=$dir INSTANCE_HOST=$host INSTANCE_PORT=$port ISSUERD_PORT=$issuerd_port \
    exec docker compose -p "amana-$n" -f compose.yaml -f docker-compose.instance.yml "$@"
