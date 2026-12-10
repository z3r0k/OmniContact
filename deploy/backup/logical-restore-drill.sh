#!/usr/bin/env bash
# Simulacro de restauración de un backup LÓGICO cifrado en un contenedor aislado (Fase 12).
#   deploy/backup/logical-restore-drill.sh <carpeta-del-backup>
# Verifica SHA256SUMS, descifra en memoria (tubería, sin texto plano en disco), restaura roles y
# base en un PostgreSQL nuevo sin red, y comprueba conteos y la cadena de auditoría.
set -euo pipefail
cd "$(dirname "$0")/../.."
DIR="${1:?carpeta del backup}"
PASSFILE="${LOGICAL_BACKUP_PASSFILE:-$HOME/.omnicontact/backup/logical-backup.pass}"
IMAGE="${PG_IMAGE:-omnicontact/postgres:18-pgbackrest}"
NAME="omnicontact-logical-drill-$$"
( cd "$DIR" && sha256sum -c --quiet SHA256SUMS )
ENVF=$(mktemp); chmod 600 "$ENVF"
printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_DB=omnicontact\n' "$(openssl rand -hex 24)" > "$ENVF"
dec() { gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" --decrypt "$1"; }
docker run -d --rm --name "$NAME" --network none --env-file "$ENVF" --entrypoint sh "$IMAGE" \
  -c 'docker-entrypoint.sh postgres -c listen_addresses="" & while [ ! -f /tmp/stop ]; do sleep 1; done' >/dev/null
rm -f "$ENVF"
cleanup() {
  docker exec -u postgres "$NAME" sh -c 'pg_ctl stop -D "$PGDATA" -m fast' >/dev/null 2>&1 || true
  docker exec "$NAME" touch /tmp/stop >/dev/null 2>&1 || true
}
trap cleanup EXIT
for _ in $(seq 1 120); do docker exec -u postgres "$NAME" psql -AtXqc 'select 1' -d omnicontact >/dev/null 2>&1 && break; sleep 1; done
# El entrypoint reinicia el servidor tras la inicialización: se espera a que quede estable.
sleep 3; for _ in $(seq 1 60); do docker exec -u postgres "$NAME" psql -AtXqc 'select 1' -d omnicontact >/dev/null 2>&1 && break; sleep 1; done
psql_() { docker exec -i -u postgres "$NAME" psql -AtXq -d omnicontact "$@"; }
t0=$(date +%s.%N)
# Roles: 'postgres' ya existe (el error de CREATE ROLE postgres es esperado y se filtra).
dec "$DIR/globals.sql.gpg" | psql_ 2>&1 | grep -v 'role "postgres" already exists' || true
dec "$DIR/omnicontact.dump.gpg" | docker exec -i -u postgres "$NAME" pg_restore -d omnicontact --exit-on-error
t1=$(date +%s.%N)
sql() { psql_ -c "$1"; }
echo "restauracion_logica_s=$(echo "$t1 - $t0" | bc)"
echo "conversaciones=$(sql 'SELECT count(*) FROM conversation.conversations') casos_pqrs=$(sql 'SELECT count(*) FROM cases.pqrs_cases') eventos_outbox=$(sql 'SELECT count(*) FROM integration.outbox_events') auditoria=$(sql 'SELECT count(*) FROM audit.audit_events')"
echo "rls_forzada_tablas=$(sql "SELECT count(*) FROM pg_class WHERE relforcerowsecurity")"
echo "cadena_auditoria(validos/tenants/eventos)=$(sql "SELECT count(*) FILTER (WHERE v.is_valid) || '/' || count(*) || '/' || coalesce(sum(v.checked_events),0) FROM platform.tenants t CROSS JOIN LATERAL audit.verify_hash_chain(t.id) v")"
