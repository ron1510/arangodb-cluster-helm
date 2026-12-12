#!/bin/sh
set -eu
# Record PID 1's start tick so a container restart in the same Pod does not
# inherit the old process's draining state through its retained emptyDir.
awk '{print $22}' /proc/1/stat > /tmp/arangodb-draining
# Endpoint deletion also happens asynchronously when Kubernetes terminates a Pod.
sleep "$ARANGO_ENDPOINT_PROPAGATION_SECONDS"
arangosh --configuration none --server.endpoint tcp://127.0.0.1:8529 \
  --javascript.startup-directory /usr/share/arangodb3/js \
  --log.output + \
  --server.jwt-secret-keyfile /run/secrets/arangodb-jwt/jwtSecret \
  --server.connection-timeout 5 --server.request-timeout 10 \
  --javascript.execute /opt/arangodb/drain.js
