#!/bin/sh
set -eu
ARANGO_ADMIN_USERNAME="$(cat /run/secrets/arangodb-admin/username; printf '.')"
ARANGO_ADMIN_USERNAME=${ARANGO_ADMIN_USERNAME%.}
ARANGO_ADMIN_PASSWORD="$(cat /run/secrets/arangodb-admin/password; printf '.')"
ARANGO_ADMIN_PASSWORD=${ARANGO_ADMIN_PASSWORD%.}
export ARANGO_ADMIN_USERNAME ARANGO_ADMIN_PASSWORD
deadline=$(($(date +%s) + ARANGO_TEST_TIMEOUT))
while [ "$(date +%s)" -lt "$deadline" ]; do
  if arangosh --configuration none --server.endpoint "$ARANGO_ENDPOINT" \
    --javascript.startup-directory /usr/share/arangodb3/js --log.output + \
    --server.username '@ARANGO_ADMIN_USERNAME@' --server.password '@ARANGO_ADMIN_PASSWORD@' \
    --server.connection-timeout 5 --server.request-timeout 30 \
    --javascript.execute /opt/arangodb/health.js; then
    exit 0
  fi
  sleep 10
done
echo 'Authenticated cluster health test deadline exceeded.' >&2
exit 1
