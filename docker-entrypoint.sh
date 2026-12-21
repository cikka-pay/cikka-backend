#!/bin/sh
# Container start: apply database migrations, then run the API.
#
#   RUN_MIGRATIONS=false            skip migrations on this replica (e.g. when a release step runs them)
#   PRISMA_ROLLBACK_MIGRATIONS="…"  space-separated migration names to mark rolled-back before deploying.
#                                   Self-heal for idempotent migrations left "failed" by an interrupted
#                                   start (Prisma error P3009). No-op for migrations that are not failed.
#                                   Unset = the two migrations that needed this historically.
#
# `prisma migrate deploy` takes a Postgres advisory lock, so several replicas starting together are safe.
set -e

PRISMA="node_modules/prisma/build/index.js"

if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  for m in ${PRISMA_ROLLBACK_MIGRATIONS-20261229100000_notification_engine 20261230100000_damage_claims}; do
    node "$PRISMA" migrate resolve --rolled-back "$m" >/dev/null 2>&1 || true
  done
  node "$PRISMA" migrate deploy
else
  echo "RUN_MIGRATIONS=false - skipping prisma migrate deploy"
fi

# exec: node becomes PID 1 so it receives SIGTERM from the platform and shuts down gracefully
exec node dist/server.js
