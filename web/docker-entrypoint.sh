#!/bin/sh
set -e

echo "==> Running Prisma database migrations..."
if ./migrate-cli/node_modules/.bin/prisma migrate deploy --schema ./prisma/schema.prisma; then
  echo "==> Database migrations applied successfully."
else
  echo "==> WARNING: Prisma migration failed or database was not reachable." >&2
  echo "==> Continuing startup so server can accept health checks and log details..." >&2
fi

echo "==> Starting Next.js server on port ${PORT:-8080}..."
# Yahoo article responses carry ~40KB of headers. Node's default limit is
# 16KB, and the fetch then fails with UND_ERR_HEADERS_OVERFLOW before any
# status exists — Cloud Run reports that as "Could not fetch".
exec node --max-http-header-size=131072 server.js
