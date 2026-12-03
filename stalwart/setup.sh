#!/bin/bash
# Points the mail server's blob store (the messages, attachments included) at the S3 bucket, before
# it first starts: it reads its blob store at start only, and moves no blob from one to another.
# Run at every start, in the mail server's image, with its configuration: it starts the server in
# recovery mode, reachable from this container only, sets the blob store over JMAP and stops it.
#
# S3_URL, S3_REGION and S3_BUCKET name the storage, S3_ACCESS_KEY its access key. The secret key is
# not stored: the mail server reads it from its own S3_SECRET_KEY at run time.
#
# A server whose blob store is already that bucket is left alone. One that keeps its messages
# elsewhere is refused, as they would become unreadable: its database, when it has no account yet.
set -euo pipefail

port=8080
password=$(cat /proc/sys/kernel/random/uuid)
auth=$(printf 'setup:%s' "$password" | base64 -w0)

STALWART_RECOVERY_MODE=true STALWART_RECOVERY_MODE_BIND=127.0.0.1 STALWART_RECOVERY_MODE_PORT=$port \
    STALWART_RECOVERY_ADMIN="setup:$password" STALWART_RECOVERY_MODE_LOG_LEVEL=warn \
    /usr/local/bin/stalwart --config /etc/stalwart/config.json &
server=$!
trap 'kill "$server" 2>/dev/null; wait "$server" 2>/dev/null || true' EXIT

# One HTTP request to the server, the body of its answer on stdout.
request() {
    local method=$1 path=$2 body=${3:-}
    exec 3<>"/dev/tcp/127.0.0.1/$port"
    printf '%s %s HTTP/1.0\r\nHost: localhost\r\nAuthorization: Basic %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s' \
        "$method" "$path" "$auth" "${#body}" "$body" >&3
    sed '1,/^\r$/d' <&3
    exec 3>&-
}

# A failed connection would end this shell: tried in a subshell.
for _ in $(seq 60); do
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && break
    sleep 1
done
account=$(request GET /jmap/session | grep -o '"urn:stalwart:jmap":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -z "$account" ]; then
    echo "stalwart-setup: the mail server did not answer in recovery mode" >&2
    exit 1
fi

jmap() {
    request POST /jmap/ "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[$1]}"
}

current=$(jmap "[\"x:BlobStore/get\",{\"accountId\":\"$account\",\"ids\":[\"singleton\"]},\"g\"]")
target="$S3_URL/$S3_BUCKET"
if grep -q '"@type":"S3"' <<<"$current"; then
    if grep -q "\"bucket\":\"$S3_BUCKET\"" <<<"$current" && grep -q "\"url\":\"$S3_URL\"" <<<"$current"; then
        echo "stalwart-setup: messages kept in $target"
        exit 0
    fi
    echo "stalwart-setup: the mail server keeps its messages in another bucket; moving them is not done here" >&2
    exit 1
fi
if ! grep -q '"@type":"Default"' <<<"$current"; then
    echo "stalwart-setup: the mail server keeps its messages in another store; moving them is not done here" >&2
    exit 1
fi
accounts=$(jmap "[\"x:Account/get\",{\"accountId\":\"$account\",\"properties\":[\"id\"]},\"a\"]")
if ! grep -q '"list":\[\]' <<<"$accounts"; then
    echo "stalwart-setup: the mail server already keeps messages in its database; start it over or migrate them" >&2
    exit 1
fi

store=$(printf '{"@type":"S3","bucket":"%s","region":{"@type":"Custom","url":"%s","region":"%s"},"accessKeyId":{"@type":"Value","value":"%s"},"secretKey":{"@type":"EnvironmentVariable","variableName":"S3_SECRET_KEY"}}' \
    "$S3_BUCKET" "$S3_URL" "${S3_REGION:-us-east-1}" "$S3_ACCESS_KEY")
answer=$(jmap "[\"x:BlobStore/set\",{\"accountId\":\"$account\",\"update\":{\"singleton\":$store}},\"s\"]")
if ! grep -q '"updated":{"singleton"' <<<"$answer"; then
    echo "stalwart-setup: the blob store was refused: $answer" >&2
    exit 1
fi
echo "stalwart-setup: messages kept in $target"
