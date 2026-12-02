#!/bin/sh
# Container start: apply schema migrations, then run the API.
set -e
node dist/db/migrate.js
exec node dist/server.js
