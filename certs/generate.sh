#!/bin/sh
# Development certificates, made once into the "certs" volume (root docker-compose.yml):
# issuerd delivers webhooks over HTTPS only, so the sync service needs a certificate
# issuerd trusts. A local CA signs it; issuerd trusts that CA next to the usual roots.
set -eu
cd /certs
# All three or none: a volume left half-made by an interrupted run is made again.
if [ ! -f sync.crt ] || [ ! -f sync.key ] || [ ! -f ca.crt ]; then
  apk add --no-cache openssl >/dev/null
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/CN=Amana development CA" -keyout ca.key -out ca.crt 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -subj "/CN=sync" -keyout sync.key -out sync.csr 2>/dev/null
  printf 'subjectAltName=DNS:sync\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > sync.ext
  openssl x509 -req -in sync.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 3650 \
    -extfile sync.ext -out sync.crt 2>/dev/null
  # Nothing else is ever signed with it.
  rm ca.key ca.srl sync.csr sync.ext
fi
cat /etc/ssl/certs/ca-certificates.crt ca.crt > ca-bundle.pem
# The sync service runs as nobody: it must read its key. Development only.
chmod 644 ./*
echo "certs: ready"
