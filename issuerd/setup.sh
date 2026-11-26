#!/bin/sh
# Gives the sync service's service account its admin roles. provision.yaml
# creates the client (CLIENT_ID, master realm), but cannot assign roles to the
# account behind it. Idempotent: roles already held are left as they are.
set -eu

apk add --no-cache --quiet curl jq

token=$(curl -fsS "$ISSUERD_URL/realms/master/protocol/openid-connect/token" \
    -d grant_type=password -d client_id=admin-cli \
    --data-urlencode "username=$ADMIN_USERNAME" --data-urlencode "password=$ADMIN_PASSWORD" |
    jq -r .access_token)
api() {
    curl -fsS -H "authorization: Bearer $token" -H "content-type: application/json" "$@"
}

admin="$ISSUERD_URL/admin/realms/master"
client=$(api "$admin/clients?clientId=$CLIENT_ID" | jq -r --arg id "$CLIENT_ID" '.[] | select(.client_id == $id) | .id')
if [ -z "$client" ]; then
    echo "issuerd: no client $CLIENT_ID in the master realm (see provision.yaml)" >&2
    exit 1
fi
# Created on first use.
account=$(api "$admin/clients/$client/service-account-user" | jq -r .id)

roles=$(api "$admin/roles" | jq -c --arg names "$ROLES" \
    '($names | split(" ")) as $wanted | [.[] | select(.name as $n | $wanted | index($n)) | {id, name}]')
if [ "$(echo "$roles" | jq length)" -ne "$(echo "$ROLES" | wc -w)" ]; then
    echo "issuerd: some of the roles \"$ROLES\" do not exist in the master realm" >&2
    exit 1
fi
api -X POST "$admin/users/$account/role-mappings/realm" -d "$roles"
echo "issuerd: $CLIENT_ID's service account holds $ROLES"
