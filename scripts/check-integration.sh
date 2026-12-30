#!/usr/bin/env bash
# Run only on a fresh, isolated test database. Do not reset or reuse a populated one.
set -euo pipefail
cd "$(dirname "$0")/.."
node <<'JS'
const { Client } = require('pg');
const url = new URL(process.env.DATABASE_URL);
if (process.env.NODE_ENV !== 'test' || url.host !== '127.0.0.1:55433' ||
    url.pathname !== '/propcontrol_integration' || url.search) throw new Error('Usá la base local descartable de integración.');
const client = new Client({ connectionString: url.href });
(async () => {
    await client.connect();
    const { rows } = await client.query("select count(*)::int as n from pg_tables where schemaname = 'public'");
    if (rows[0].n) throw new Error('La base de prueba debe estar vacía.');
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => client.end());
JS
export INITIAL_ADMIN_EMAIL="${INTEGRATION_ADMIN_EMAIL:?}"
export INITIAL_ADMIN_PASSWORD="${INTEGRATION_ADMIN_PASSWORD:?}"
export INITIAL_ADMIN_NAME='Operador de integración'
export INTEGRATION_API_URL=http://127.0.0.1:3100/api
export FRONTEND_URL=http://127.0.0.1:4180
server=''
work=$(mktemp -d)
export UPLOAD_DIR="$work/uploads" BACKUPS_DIR="$work/backups"
cleanup() {
    if [[ -n "${server:-}" ]]; then
        kill "$server" 2>/dev/null || true
        wait "$server" 2>/dev/null || true
    fi
    rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$UPLOAD_DIR" "$BACKUPS_DIR"
npx --no-install prisma migrate deploy
npm run setup:installation
node -e "require('./dist/app').default.listen(3100,'127.0.0.1')" >"$BACKUPS_DIR/server.log" 2>&1 &
server=$!
for _ in {1..30}; do
    kill -0 "$server"
    if curl -fsS "$INTEGRATION_API_URL/health/ready" >/dev/null 2>&1; then break; fi
    sleep 1
done
kill -0 "$server"
curl -fsS "$INTEGRATION_API_URL/health/ready" >/dev/null
npm run test:integration
