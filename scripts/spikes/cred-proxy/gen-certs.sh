#!/usr/bin/env bash
# Throwaway CA and one leaf certificate for the CONNECT logger, so it can read the path and header names of any HTTPS call
# Claude Code makes outside ANTHROPIC_BASE_URL. Only the spike's child trusts it (NODE_EXTRA_CA_CERTS). Not a secret worth keeping:
# delete the folder after the spike.
set -euo pipefail
D=$1; mkdir -p "$D"; cd "$D"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj "/CN=bulig spike CA" 2>/dev/null
cat > leaf.ext <<X
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:api.anthropic.com,DNS:anthropic.com,DNS:*.anthropic.com,DNS:claude.ai,DNS:*.claude.ai,DNS:statsig.com,DNS:*.statsig.com,DNS:*.statsigapi.net,DNS:statsigapi.net,DNS:*.sentry.io,DNS:sentry.io,DNS:*.ingest.sentry.io,DNS:*.ingest.us.sentry.io,DNS:*.datadoghq.com,DNS:*.logs.us5.datadoghq.com,DNS:registry.npmjs.org,DNS:storage.googleapis.com,DNS:*.growthbook.io,DNS:cdn.growthbook.io
X
openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj "/CN=api.anthropic.com" 2>/dev/null
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 2 -extfile leaf.ext 2>/dev/null
echo "$D"
