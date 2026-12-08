#!/bin/sh
# Creates the buckets the services store objects in, run at every start: what exists is kept.
#
# BUCKETS lists bucket names, space-separated; S3_URL, S3_ACCESS_KEY and S3_SECRET_KEY name the
# storage and the credentials allowed to create them.
set -eu

for bucket in $BUCKETS; do
    case $bucket in
        '' | *[!a-z0-9-]*)
            echo "rustfs-setup: '$bucket' is not a bucket name (a-z, 0-9 and - only)" >&2
            exit 1
            ;;
    esac
    status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
        --aws-sigv4 "aws:amz:us-east-1:s3" --user "$S3_ACCESS_KEY:$S3_SECRET_KEY" \
        --request PUT "$S3_URL/$bucket")
    case $status in
        200 | 409) echo "rustfs-setup: bucket '$bucket' ready" ;;
        *)
            echo "rustfs-setup: creating bucket '$bucket' failed (HTTP $status)" >&2
            exit 1
            ;;
    esac
done
