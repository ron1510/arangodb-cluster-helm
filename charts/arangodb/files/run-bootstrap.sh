#!/bin/sh
set -eu
deadline=$(($(date +%s) + ARANGO_BOOTSTRAP_TIMEOUT))
while [ "$(date +%s)" -lt "$deadline" ]; do
  if arangosh --configuration none --server.endpoint "$ARANGO_ENDPOINT" \
    --javascript.startup-directory /usr/share/arangodb3/js \
    --log.output + \
    --server.jwt-secret-keyfile /run/secrets/arangodb-jwt/jwtSecret \
    --server.connection-timeout 5 --server.request-timeout 30 \
    --javascript.execute /opt/arangodb/bootstrap.js; then
    exit 0
  fi
  echo 'Bootstrap waiting for cluster readiness or retrying idempotent configuration.'
  sleep 10
done
echo 'Bootstrap deadline exceeded.' >&2
exit 1
